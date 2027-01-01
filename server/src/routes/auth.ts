import { registerDesktopRecoveryKeyRoutes } from "./desktop-recovery-key.js";
import { deviceKeyOf, secretTag as deviceSecretTag } from "../devices.js";
import type express from "express";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  clearedCookie, clearedDeviceCookie, createSession, DECOY_HASH, DEVICE_COOKIE, deviceCookie, hashPassword,
  LoginThrottle, parseCookies, sessionCookie, sessionLifetimeMs, verifyPassword as verifyPasswordHash,
  type LoginReservation, type SessionInfo,
} from "../auth.js";
import {
  accountCount, childMayLeave, childPolicy, compensateHandoff, deviceCookieValue, DEVICE_ACCOUNT_LIMIT, handoffSnapshot,
  ensureRecord, enterActive, handOff, hashDeviceSecret, leaveActive, listedEntries,
  matchCredential, MAX_PENDING_CREDENTIALS, newDeviceSecret, observedExpiry, parseDeviceCookie,
  PENDING_CREDENTIAL_MS, pruneRecord, removeAccountFromDevices, type DeviceRecord, type HandoffSnapshot,
} from "../device-accounts.js";
import { AppError, messageKeyOf } from "../errors.js";
import { canonicalAddress, clientAddress, clientAddressKey, clientAddressLabel, type ClientAddress } from "../client-address.js";
import { isUiLanguage } from "../language.js";
import { log } from "../logger.js";
import { profileAttempts } from "../profile-attempts.js";
import type { SecurityEvent } from "../notifications/security-events.js";
import { assertUnrestricted, logoutDenied, RestrictedError, restrictedMode } from "../restricted.js";
import { signInGuard } from "../sign-in-guard.js";
import { settleSignIn } from "../sign-in-issuance.js";
import { deviceDescription } from "../sign-in-history.js";
import { SignInPolicyError, type BanVerdict, type LockKey } from "../sign-in-policy.js";
import { appendPendingSignIn, PENDING_SIGN_IN_CAP, type PendingSignIn, type State } from "../store.js";
import {
  hashRecoveryCode, newRecoveryCodes, newTotpSecret, otpauthUri, secretTag, SignInChallenges, verifyTotp,
} from "../totp.js";
import {
  matchFactor, MAX_TWO_FACTOR_APPS, newAppId, parseAppName, spendFactor, twoFactorStatus,
  type FactorMatch, type SecondFactorBody,
} from "../two-factor.js";
import {
  checkNewPassword, claimLegacyData, emptyUserData, findUser, findUserById, type MigratableState, newUserId, PIN_PATTERN,
  avatarField, effectiveUnlock, normalizeUsername, twoFactorSetupRequired, USERNAME_MIN, type UserRecord,
} from "../users.js";
import { asyncRoute, sendRotatedSession, type DevicePrincipal, type RouteContext } from "./context.js";

const pendingSetups = new Map<string, { secret: string; expiresAt: number }>();
const SETUP_TTL_MS = 10 * 60_000;

interface PendingAdd {
  setupId: string;
  secret: string;
  userId: string;
  accountSecret: string;
  expiresAt: number;
}

const pendingAdds = new Map<string, PendingAdd>();

const tooManyAttempts = (retryAfterMs: number): AppError => {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  const error = new AppError(
    `Too many failed attempts. Try again in ${seconds} s.`,
    "err.tooManyAttempts",
    429,
    { seconds },
  ) as AppError & { retryAfterMs: number };
  error.retryAfterMs = seconds * 1000;
  return error;
};

const sendTooManyAttempts = (res: express.Response, retryAfterMs: number) => {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return res.status(429).setHeader("retry-after", String(seconds)).json({
    error: `Too many failed attempts. Try again in ${seconds} s.`,
    messageKey: "err.tooManyAttempts",
    vars: { seconds },
  });
};

export const sendSourceBan = (res: express.Response, verdict: Extract<BanVerdict, { banned: true }>) => {
  log("WARN", "Sign-in refused by a source ban", { permanent: verdict.permanent });
  if (verdict.permanent) {
    return res.status(429).json({
      error: "Sign-in from this address is blocked.",
      messageKey: "err.signInBannedPermanent",
      permanent: true,
    });
  }
  const seconds = verdict.retryAfterSeconds;
  return res.status(429).setHeader("retry-after", String(seconds)).json({
    error: `Sign-in from this address is blocked. Try again in ${seconds} s.`,
    messageKey: "err.signInBanned",
    vars: { seconds },
    retryAfterSeconds: seconds,
  });
};

export const sendSignInUnavailable = (res: express.Response) =>
  res.status(503).json({
    error: "Sign-in is temporarily unavailable. Try again later.",
    messageKey: "err.signInUnavailable",
  });

const auditLogContext = (
  event: string | undefined,
  fallback: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => event ? { event, ...extra } : { ...fallback, ...extra };

export const privateAuthResponses: express.RequestHandler = (_req, res, next) => {
  res.setHeader("cache-control", "private, no-store");
  res.setHeader("pragma", "no-cache");
  res.vary("Cookie");
  next();
};

const secondFactorBody = (value: unknown): SecondFactorBody =>
  value !== null && typeof value === "object" ? value as SecondFactorBody : {};

const hasSecondFactorCode = (body: SecondFactorBody): boolean =>
  typeof body.code === "string" || typeof body.recoveryCode === "string";

const requiredFor = (user: UserRecord, settings: { requireAdminTwoFactor?: boolean }): boolean =>
  user.role === "admin" && !user.child && settings.requireAdminTwoFactor === true;

const activeUserOf = (record: DeviceRecord | undefined, users: readonly UserRecord[]) =>
  record?.active ? findUserById([...users], record.active.userId) : undefined;

const observedRecord = (
  record: DeviceRecord,
  key: string,
  expiryOf: (key: string, sid: string) => number | undefined,
): DeviceRecord => {
  const slot = record.active;
  const entry = slot ? record.entries[slot.userId] : undefined;
  if (!slot || !entry) return record;
  const expiresAt = observedExpiry(slot, expiryOf(key, slot.sid));
  if (expiresAt <= entry.expiresAt) return record;
  return { ...record, entries: { ...record.entries, [slot.userId]: { ...entry, expiresAt } } };
};

const reissueDeviceSession = (
  state: State,
  key: string | undefined,
  user: UserRecord,
  session: SessionInfo,
  sid: string,
  now: number,
): void => {
  if (!key) return;
  const record = state.deviceAccounts?.[key];
  if (!record) return;
  const entry = record.entries[user.id];
  if (entry) record.entries[user.id] = { ...entry, secretTag: deviceSecretTag(user.secret) };
  enterActive(
    state,
    key,
    user,
    { userId: user.id, sid, expiresAt: session.expiresAt, remember: session.remember },
    { renewEntry: false, proof: false },
    now,
  );
};

const assertDeviceMutation = (req: express.Request, principal: DevicePrincipal): void => {
  if (principal.session) return;
  const site = req.get("sec-fetch-site");
  if (!req.is("application/json") || (site !== undefined && site !== "same-origin")) {
    throw new AppError("This account may not do that.", "err.notAllowed", 403);
  }
};

/** Replaces the one record inside the list the state holds now. A whole array read before
 *  the write must never go back over a change that landed in between. */
const withUser = (state: State, id: string, change: (user: UserRecord) => UserRecord) => {
  state.users = (state.users ?? []).map((user) => user.id === id ? change(user) : user);
};

/** Runs a signed-in password (and code) check under the account's failure record: a wrong
 *  password or code counts against the account, anything else gives the attempt back. */
export type VerifyAccount = (userId: string, verify: () => Promise<void>) => Promise<void>;

export function registerAuthRoutes(
  app: express.Application,
  ctx: RouteContext,
  verifyPassword = verifyPasswordHash,
): { verifyAccount: VerifyAccount } {
  const update = <T>(
    event: SecurityEvent | undefined,
    change: () => Promise<T>,
  ): Promise<T> => event && ctx.security ? ctx.security.around(event, change) : change();
  const challenges = new SignInChallenges();
  const logins = new LoginThrottle();
  const accountFailures = new LoginThrottle();
  // Sign-in has a source-wide ceiling plus an account record for that source. Signed-in
  // password and factor checks share one record per account id.
  const sourceKey = (address: string) => `source:${address}`;
  const signInAccountKey = (username: string, address: string) => {
    const digest = createHash("sha256").update(normalizeUsername(username)).digest("hex");
    return `sign-in:${address}:${digest}`;
  };
  const signedInAccountKey = (userId: string) => `account:${userId}`;
  const guard = signInGuard(ctx);
  const checkSourceBan = async (res: express.Response, address: ClientAddress, userAgent?: string) => {
    try {
      const verdict = await guard.sourceBan(address);
      if (!verdict.banned) return;
      await guard.refusal({ outcome: "throttled", address, userAgent });
      return sendSourceBan(res, verdict);
    } catch (error) {
      if (error instanceof SignInPolicyError) return sendSignInUnavailable(res);
      throw error;
    }
  };
  const reserveAccount = (userId: string): LoginReservation => {
    const attempt = accountFailures.reserve([signedInAccountKey(userId)]);
    if (!attempt.admitted) throw tooManyAttempts(attempt.retryAfterMs);
    return attempt;
  };
  // A signed-in check that passed gives back only its own reservation. Clearing the account's
  // record instead would let a password-only success (a PIN change) wipe the wrong codes before
  // it, and guessing a code would never be slowed for somebody who holds session and password.
  const releaseUnlessWrongCode = (reservation: LoginReservation, error: unknown) => {
    if (messageKeyOf(error) !== "err.badCode") accountFailures.release(reservation);
  };
  const pendingAddChains = new Map<string, Promise<void>>();
  const serializePendingAdd = async <T>(userId: string, run: () => Promise<T>): Promise<T> => {
    const previous = pendingAddChains.get(userId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    pendingAddChains.set(userId, tail);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (pendingAddChains.get(userId) === tail) pendingAddChains.delete(userId);
    }
  };
  const twoFactorAppsUser = (req: express.Request): UserRecord => {
    const user = ctx.currentUser(req);
    if (!user) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    if (restrictedMode()) throw new RestrictedError();
    if (user.child) throw new AppError("Child accounts cannot use two-factor sign-in.", "err.twoFactorNotForChild", 403);
    if (!user.twoFactor) throw new AppError("Two-factor sign-in is not on.", "err.twoFactorOff", 409);
    return user;
  };
  const liveTwoFactorAppsUser = (state: State, user: UserRecord): UserRecord => {
    const live = findUserById(state.users ?? [], user.id);
    if (!live || live.disabled || live.secret !== user.secret) {
      throw new AppError("Not signed in.", "err.notSignedIn", 401);
    }
    if (live.child) throw new AppError("Child accounts cannot use two-factor sign-in.", "err.twoFactorNotForChild", 403);
    if (!live.twoFactor) throw new AppError("Two-factor sign-in is not on.", "err.twoFactorOff", 409);
    if (restrictedMode()) throw new RestrictedError();
    return live;
  };
  const failedTwoFactorCode = (user: UserRecord) => {
    log("WARN", "Failed two-factor code", { username: user.username });
  };
  const verifyAccount: VerifyAccount = async (userId, verify) => {
    const attempt = reserveAccount(userId);
    try {
      await verify();
    } catch (error) {
      if (messageKeyOf(error) !== "err.wrongCurrentPassword") releaseUnlessWrongCode(attempt, error);
      throw error;
    }
    accountFailures.release(attempt);
  };
  registerDesktopRecoveryKeyRoutes(app, ctx, verifyAccount);

  app.get("/api/auth/me", (req, res) => {
    // The language rides along on the one call the sign-in and setup screens can make
    // unauthenticated; without it they would render before knowing which one to use.
    const user = ctx.currentUser(req);
    // Nobody signed in means no personal choice to read, so the first account's language is
    // the best guess for the screen that is about to be shown.
    // Before the first account there is no choice to read at all, only the defaults, and sending
    // their English would override what the page already knows: the language picked in the
    // desktop app, or the browser's. The first-run screen keeps its own guess then.
    if (ctx.needsSetup()) return res.json({ setup: true });
    const language = ctx.store.prefs(user?.id ?? ctx.store.users()[0]?.id).uiLanguage;
    if (!user) return res.status(401).json({ error: "Not signed in.", messageKey: "err.notSignedIn", language });
    // The flag travels, because the gate that enforces it is invisible from the outside: the
    // interface would otherwise render the whole app and watch every call it makes come back
    // refused, with nothing to say why or what to do about it.
    const principal = ctx.currentDevice(req);
    const users = ctx.store.users();
    const record = principal?.record;
    const now = Date.now();
    const expiryOf = (key: string, sid: string) => ctx.devices?.expiryOf(key, sid);
    const policy = record ? childPolicy(record, activeUserOf(record, users)) : childPolicy(undefined, user);
    const count = record ? accountCount(observedRecord(record, principal!.key, expiryOf), now, users) : 1;
    const canAdd = !restrictedMode() && !policy && count < DEVICE_ACCOUNT_LIMIT;
    const canSwitch = !restrictedMode() && (
      canAdd
      || Boolean(record && listedEntries(
        observedRecord(record, principal!.key, expiryOf),
        users,
        now,
        policy,
        record.active?.userId,
      ).some((entry) => entry.user.id !== user.id))
    );
    res.json({
      id: user.id,
      ...(ctx.serverId === undefined ? {} : { serverId: ctx.serverId }),
      username: user.username,
      role: user.role,
      language,
      mustChangePassword: Boolean(user.mustChangePassword),
      child: Boolean(user.child),
      catalogue: Boolean(user.child && user.catalogue),
      canSwitch,
      deviceCredential: Boolean(principal?.credential),
      hasPin: Boolean(user.pinHash),
      twoFactor: Boolean(user.twoFactor),
      twoFactorSetupRequired: twoFactorSetupRequired(user, ctx.store.settings()),
      unlock: effectiveUnlock(user),
      ...avatarField(user),
      ...(res.locals.tvUpdateRequest === undefined ? {} : { tvUpdateRequest: res.locals.tvUpdateRequest }),
    });
  });

  const isLoopbackSocket = (address: string | undefined) => ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address ?? "");

  /** First-run account setup. Available only until an account exists. */
  app.post("/api/auth/setup", asyncRoute(async (req, res) => {
    if (!ctx.needsSetup()) throw new AppError("An account already exists.", "err.setupDone");
    // A desktop app shared with the network before its first account would otherwise hand the
    // administrator to whichever device on the Wi-Fi answered the setup screen first.
    if (process.env.HOST_CHECK === "published" && !isLoopbackSocket(req.socket.remoteAddress)) {
      throw new AppError("Create the first account on the computer that runs the app.", "err.setupLocalOnly", 403);
    }
    const username = String(req.body.username ?? "").trim();
    const password = String(req.body.password ?? "");
    if (username.length < 3) throw new AppError("The username needs at least 3 characters.", "auth.usernameTooShort");
    checkNewPassword(password, "admin");
    const language = isUiLanguage(req.body.language) ? req.body.language : undefined;
    const passwordHash = await hashPassword(password);
    const secret = randomBytes(32).toString("hex");
    const id = newUserId(ctx.store.users().map((user) => user.id));
    // The first-run language choice is also the best guess at which audio and
    // subtitles this household wants. Both stay editable in Settings afterwards.
    // A client that sends no language leaves the interface where it is, and the
    // tracks still follow it -- otherwise they would keep the English default.
    const chosen = language ?? ctx.store.prefs(undefined).uiLanguage;
    await update({ change: "adminCreated", accountId: id }, () => ctx.store.update((state) => {
      // Checked again here, not only above: hashing a password takes long enough for a second
      // request to arrive in the middle of it, and both would pass a check made before the
      // await. Two administrators would exist, each holding a session nobody handed out.
      if ((state.users ?? []).length) throw new AppError("An account already exists.", "err.setupDone");
      state.users = [...(state.users ?? []), {
        id, username, passwordHash, secret, role: "admin", createdAt: new Date().toISOString(),
        permissions: { downloadToLibrary: true, downloadToDevice: true }, roleId: "downloader", permissionsVersion: 0,
      }];
      state.userData = {
        ...(state.userData ?? {}),
        [id]: { ...emptyUserData(), prefs: { uiLanguage: chosen, audioLanguage: chosen, subtitleLanguage: chosen } },
      };
      // Whatever the install already had belongs to the account being made. A fresh install
      // has nothing to claim; an install that reached this screen because its `admin/admin`
      // account was thrown away at boot has everything -- favourites, watchlist, progress and
      // markers -- still at the top level, in the shape that predates accounts. The language
      // just chosen wins over the one the old settings carried.
      claimLegacyData(state as unknown as MigratableState, id);
      state.schemaVersion = 3;
    }));
    const lifetimeMs = sessionLifetimeMs({ sessionDays: undefined });
    const expiresAt = Date.now() + lifetimeMs;
    res.setHeader("set-cookie", sessionCookie(createSession(secret, id, expiresAt), true, ctx.isSecure(req), Math.floor(lifetimeMs / 1000)));
    log("INFO", "Account created on first run", { username, language: chosen });
    res.status(201).json({ username, role: "admin", language: chosen });
  }));
  app.post("/api/auth/login", asyncRoute(async (req, res) => {
    const username = String(req.body.username ?? "");
    const password = String(req.body.password ?? "");
    const remember = Boolean(req.body.remember);
    const client = clientAddress(req);
    const from = clientAddressLabel(client);
    const userAgent = req.get("user-agent");
    const deviceName = req.body?.deviceName;
    const requestDevice = ctx.currentDevice(req);
    const requestDeviceCredential = requestDevice?.record ? requestDevice.record.credential ?? null : undefined;
    const restricted = restrictedMode();
    const refusal = await checkSourceBan(res, client, userAgent);
    if (refusal) return refusal;
    const clientKey = clientAddressKey(client);
    const accountKey = signInAccountKey(username, clientKey);
    const stored = findUser(ctx.store.users(), username);
    const lockKey: LockKey = stored
      ? { kind: "account", id: stored.id }
      : { kind: "name", name: username };
    const attempt = logins.reserve([accountKey, sourceKey(clientKey)]);
    if (!attempt.admitted) {
      await guard.refusal({ outcome: "throttled", address: client, userAgent });
      // The name and address stay out of the log: a refusal stores no history row to point at.
      log("WARN", "Sign-in refused after repeated failures", { outcome: "throttled", waitSeconds: Math.ceil(attempt.retryAfterMs / 1000) });
      return sendTooManyAttempts(res, attempt.retryAfterMs);
    }
    // A disabled account is answered exactly like one that is not there at all: the
    // reason is not something a guess may learn.
    const account = stored?.disabled ? undefined : stored;
    if (!restricted && account && requestDevice?.key && requestDevice.record
      && !Object.prototype.hasOwnProperty.call(requestDevice.record.entries, account.id)) {
      const now = Date.now();
      const view = observedRecord(
        requestDevice.record,
        requestDevice.key,
        (key, sid) => ctx.devices?.expiryOf(key, sid),
      );
      if (accountCount(view, now, ctx.store.users()) >= DEVICE_ACCOUNT_LIMIT) {
        logins.release(attempt);
        throw new AppError("Too many accounts on this device.", "err.tooManyAccounts", 409);
      }
    }
    // The hash is always computed, even for a name nobody has: a short circuit here
    // would answer an unknown name faster and hand out the list of real ones.
    const passwordMatches = await verifyPassword(password, account?.passwordHash ?? DECOY_HASH);
    // `ADMIN_PASSWORD` is not a way in beside the stored password. It was, when there was one
    // account and nothing to own, but an identity with no record cannot own a job, cannot be
    // audited and cannot be disabled -- an operator who can set a variable would outrank the
    // switch without leaving a trace. Recovery runs through `ADMIN_PASSWORD_RESET`, which
    // resets a real account's password and says so in the log, and an install that only ever
    // had the variables is given a real account on the boot that finds it.
    // The name needs no second check: `findUser` matches it the way creation and rename keep
    // names unique, so any case of it is the same account.
    const signIn = passwordMatches ? account : undefined;
    type Decision =
      | { kind: "banned"; verdict: Extract<BanVerdict, { banned: true }> }
      | { kind: "wrong"; event?: string; locked: boolean }
      | { kind: "challenge"; challenge: string; event?: string; user: UserRecord }
      | { kind: "success"; cookie: string; deviceCookie?: string; event?: string; user: UserRecord };
    let decision: Decision;
    try {
      decision = await guard.run(async (gate) => {
        const verdict = await gate.sourceBan(client);
        if (verdict.banned) {
          await guard.refusal({ outcome: "throttled", address: client, userAgent });
          return { kind: "banned", verdict };
        }
        if (await gate.isLocked(lockKey)) {
          await guard.refusal({ outcome: "throttled", address: client, userAgent });
          return { kind: "wrong", locked: true };
        }
        if (!signIn) {
          const event = await gate.failure({
            outcome: "password_failed",
            address: client,
            typedName: username,
            ...(account ? { userId: account.id } : {}),
            userAgent,
            deviceName,
          }, lockKey);
          return { kind: "wrong", event, locked: false };
        }
        if (signIn.twoFactor) {
          const event = await gate.record({
            outcome: "factor_required",
            address: client,
            typedName: username,
            userId: signIn.id,
            userAgent,
            deviceName,
          });
          return {
            kind: "challenge",
            challenge: challenges.issue(
              signIn.id,
              remember,
              signIn.secret,
              restricted ? undefined : requestDevice?.key,
              restricted ? undefined : requestDeviceCredential,
            ),
            event,
            user: signIn,
          };
        }
        const issuedSid = randomBytes(12).toString("base64url");
        const key = requestDevice?.key ?? issuedSid;
        const now = Date.now();
        const lifetimeMs = remember ? sessionLifetimeMs(signIn) : 24 * 60 * 60 * 1000;
        const expiresAt = now + lifetimeMs;
        const firstDeviceSecret = restricted ? undefined : newDeviceSecret();
        const firstDeviceHash = firstDeviceSecret ? hashDeviceSecret(firstDeviceSecret) : undefined;
        let deviceCredential: string | undefined;
        let revoked: string[] = [];
        let previous: HandoffSnapshot = { previousChildLatch: false };
        let token = "";
        await ctx.store.update((state) => {
          const live = findUserById(state.users ?? [], signIn.id);
          if (!live || live.disabled
            || live.passwordHash !== signIn.passwordHash
            || live.secret !== signIn.secret) {
            throw new AppError("Wrong username or password.", "err.badCredentials", 401);
          }
          withUser(state, live.id, (user) => ({
            ...user,
            lastSeenAt: new Date(now).toISOString(),
          }));
          if (!restricted) {
            const description = deviceDescription(userAgent);
            const existing = state.deviceAccounts?.[key];
            const current = findUserById(state.users ?? [], live.id)!;
            previous = handoffSnapshot(existing, current.id);
            revoked = handOff(state, {
              key,
              user: current,
              sid: issuedSid,
              expiresAt,
              remember,
              description,
              proof: true,
              ...(requestDevice?.session ? { presented: requestDevice.session } : {}),
              ...(existing?.active
                ? { registryExpiresAt: ctx.devices?.expiryOf(key, existing.active.sid) }
                : {}),
            }, now).revoked;
            if (!existing && firstDeviceSecret && firstDeviceHash) {
              const record = ensureRecord(state, key, description);
              record.pending = [{ hash: firstDeviceHash, until: now + PENDING_CREDENTIAL_MS }];
              deviceCredential = deviceCookieValue(key, firstDeviceSecret);
            }
          }
          token = createSession(
            live.secret,
            signIn.id,
            expiresAt,
            issuedSid,
            remember,
            undefined,
            restricted ? undefined : key,
          );
        });
        for (const sid of revoked) await ctx.stopOwnedPlayback(sid);
        let event: string | undefined;
        try {
          event = await gate.record({
            outcome: "success",
            address: client,
            typedName: username,
            userId: signIn.id,
            userAgent,
            deviceName,
          });
        } catch (error) {
          if (!restricted) {
            await ctx.store.update((state) => compensateHandoff(state, {
              key,
              userId: signIn.id,
              sid: issuedSid,
              expiresAt,
              ...previous,
            }, Date.now()));
          }
          throw error;
        }
        return {
          kind: "success",
          cookie: sessionCookie(token, remember, ctx.isSecure(req), remember ? Math.floor(lifetimeMs / 1000) : undefined),
          ...(deviceCredential ? { deviceCookie: deviceCookie(deviceCredential, ctx.isSecure(req)) } : {}),
          event,
          user: signIn,
        };
      });
    } catch (error) {
      logins.release(attempt);
      if (error instanceof SignInPolicyError) return sendSignInUnavailable(res);
      throw error;
    }
    if (decision.kind === "banned") {
      logins.release(attempt);
      return sendSourceBan(res, decision.verdict);
    }
    if (decision.kind === "wrong") {
      // A locked name is answered exactly like a wrong password, the in-memory throttle
      // included: releasing the reservation here would leave a locked account the one name
      // that is never slowed down, and tell it apart. The log names nobody for a refusal.
      log("WARN", "Failed sign-in", decision.locked ? {} : auditLogContext(decision.event, { username, from }));
      return res.status(401).json({ error: "Wrong username or password.", messageKey: "err.badCredentials" });
    }
    if (decision.kind === "challenge") {
      logins.release(attempt);
      log("INFO", "Sign-in password accepted, code required", auditLogContext(decision.event, { username: decision.user.username }));
      return res.status(401).json({
        error: "Enter the code from your authenticator app.",
        messageKey: "err.secondFactorRequired",
        challenge: decision.challenge,
      });
    }
    // A success clears this name's history, while the source keeps other names' failures.
    logins.succeed(accountKey);
    logins.release(attempt);
    profileAttempts.succeed(decision.user.id);
    res.append("set-cookie", decision.cookie);
    if (decision.deviceCookie) res.append("set-cookie", decision.deviceCookie);
    log("INFO", "Sign-in", auditLogContext(decision.event, { username: decision.user.username }, { remember }));
    res.json({
      username: decision.user.username,
      role: decision.user.role,
      mustChangePassword: Boolean(decision.user.mustChangePassword),
      twoFactor: false,
      twoFactorSetupRequired: twoFactorSetupRequired(decision.user, ctx.store.settings()),
    });
  }));
  app.post("/api/auth/login/code", asyncRoute(async (req, res) => {
    const body = secondFactorBody(req.body);
    const client = clientAddress(req);
    const from = clientAddressLabel(client);
    const userAgent = req.get("user-agent");
    const deviceName = req.body?.deviceName;
    const requestDevice = ctx.currentDevice(req);
    const restricted = restrictedMode();
    const refusal = await checkSourceBan(res, client, userAgent);
    if (refusal) return refusal;
    const clientKey = clientAddressKey(client);
    const sourceAttempt = logins.reserve([sourceKey(clientKey)]);
    if (!sourceAttempt.admitted) {
      await guard.refusal({ outcome: "throttled", address: client, userAgent });
      // The name and address stay out of the log: a refusal stores no history row to point at.
      log("WARN", "Sign-in refused after repeated failures", { outcome: "throttled", waitSeconds: Math.ceil(sourceAttempt.retryAfterMs / 1000) });
      return sendTooManyAttempts(res, sourceAttempt.retryAfterMs);
    }
    const claims = challenges.read(typeof req.body?.challenge === "string" ? req.body.challenge : "");
    if (!claims) {
      if (claims === null) logins.release(sourceAttempt);
      await guard.refusal({ outcome: "challenge_expired", address: client, userAgent });
      return res.status(401).json({ error: "The sign-in took too long. Enter your password again.", messageKey: "err.challengeExpired" });
    }
    if (!restricted && requestDevice && requestDevice.key !== claims.deviceKey) {
      logins.release(sourceAttempt);
      await guard.refusal({ outcome: "challenge_expired", address: client, userAgent });
      return res.status(401).json({ error: "The sign-in took too long. Enter your password again.", messageKey: "err.challengeExpired" });
    }
    const account = findUserById(ctx.store.users(), claims.userId);
    if (!account || account.disabled || !account.twoFactor || secretTag(account.secret) !== claims.secretTag) {
      logins.release(sourceAttempt);
      await guard.refusal({ outcome: "challenge_expired", address: client, userAgent });
      return res.status(401).json({ error: "The sign-in took too long. Enter your password again.", messageKey: "err.challengeExpired" });
    }
    const accountAttempt = logins.reserve([signInAccountKey(account.username, clientKey)]);
    if (!accountAttempt.admitted) {
      logins.release(sourceAttempt);
      await guard.refusal({ outcome: "throttled", address: client, userAgent });
      // The name and address stay out of the log: a refusal stores no history row to point at.
      log("WARN", "Sign-in refused after repeated failures", { outcome: "throttled", waitSeconds: Math.ceil(accountAttempt.retryAfterMs / 1000) });
      return sendTooManyAttempts(res, accountAttempt.retryAfterMs);
    }
    const matched = matchFactor(account.twoFactor, body);
    const lockKey: LockKey = { kind: "account", id: account.id };
    type Decision =
      | { kind: "banned"; verdict: Extract<BanVerdict, { banned: true }> }
      | { kind: "wrong"; event?: string; spent?: boolean; locked?: boolean }
      | { kind: "expired" }
      | { kind: "success"; cookie: string; deviceCookie?: string; event?: string; user: UserRecord };
    let decision: Decision;
    try {
      decision = await guard.run(async (gate) => {
        const verdict = await gate.sourceBan(client);
        if (verdict.banned) {
          await guard.refusal({ outcome: "throttled", address: client, userAgent });
          return { kind: "banned", verdict };
        }
        const locked = await gate.isLocked(lockKey);
        if (locked || !matched) {
          const spent = challenges.fail(claims.id);
          if (spent === undefined) {
            await guard.refusal({ outcome: "challenge_expired", address: client, userAgent });
            return { kind: "expired" };
          }
          if (locked) {
            await guard.refusal({ outcome: "throttled", address: client, userAgent });
            return { kind: "wrong", locked: true, spent };
          }
          const event = await gate.failure({
            outcome: "factor_failed",
            address: client,
            userId: account.id,
            userAgent,
            deviceName,
          }, lockKey);
          return { kind: "wrong", event, spent };
        }
        let signedIn!: UserRecord;
        const durable = ctx.signInPolicy?.available && ctx.signInHistory?.available;
        let pending: PendingSignIn | undefined;
        const issuedSid = randomBytes(12).toString("base64url");
        const issuedKey = claims.deviceKey ?? issuedSid;
        const issuedAt = Date.now();
        const lifetimeMs = claims.remember ? sessionLifetimeMs(account) : 24 * 60 * 60 * 1000;
        const expiresAt = issuedAt + lifetimeMs;
        const firstDeviceSecret = restricted ? undefined : newDeviceSecret();
        const firstDeviceHash = firstDeviceSecret ? hashDeviceSecret(firstDeviceSecret) : undefined;
        let deviceCredential: string | undefined;
        let revoked: string[] = [];
        let newDevice = false;
        let previous: HandoffSnapshot = { previousChildLatch: false };
        let token = "";
        try {
          await update(
            !durable && matched.kind === "recovery" ? { change: "recoverySignIn", accountId: account.id } : undefined,
            () => ctx.store.update((state) => {
              const live = findUserById(state.users ?? [], claims.userId);
              if (!live || live.disabled || !live.twoFactor || secretTag(live.secret) !== claims.secretTag) {
                throw new AppError("The sign-in took too long. Enter your password again.", "err.challengeExpired", 401);
              }
              const at = Date.now();
              if (!restricted) {
                const existing = state.deviceAccounts?.[issuedKey];
                if (claims.deviceCredential !== undefined
                  && (!existing || existing.credential !== (claims.deviceCredential ?? undefined))) {
                  throw new AppError("The sign-in took too long. Enter your password again.", "err.challengeExpired", 401);
                }
                const description = deviceDescription(userAgent);
                newDevice = !existing;
                previous = handoffSnapshot(existing, live.id);
                revoked = handOff(state, {
                  key: issuedKey,
                  user: live,
                  sid: issuedSid,
                  expiresAt,
                  remember: claims.remember,
                  description,
                  proof: true,
                  ...(requestDevice?.session ? { presented: requestDevice.session } : {}),
                  ...(existing?.active
                    ? { registryExpiresAt: ctx.devices?.expiryOf(issuedKey, existing.active.sid) }
                    : {}),
                }, at).revoked;
              }
              if (!challenges.take(claims.id)) {
                throw new AppError("The sign-in took too long. Enter your password again.", "err.challengeExpired", 401);
              }
              const factor = spendFactor(live.twoFactor, matched, body, at, 401);
              withUser(state, live.id, (current) => ({
                ...current,
                ...(!durable ? { lastSeenAt: new Date(at).toISOString() } : {}),
                twoFactor: factor,
              }));
              signedIn = findUserById(state.users ?? [], live.id)!;
              if (newDevice && firstDeviceSecret && firstDeviceHash) {
                const record = ensureRecord(state, issuedKey, deviceDescription(userAgent));
                record.pending = [{ hash: firstDeviceHash, until: at + PENDING_CREDENTIAL_MS }];
                deviceCredential = deviceCookieValue(issuedKey, firstDeviceSecret);
              }
              token = createSession(
                live.secret,
                live.id,
                expiresAt,
                issuedSid,
                claims.remember,
                undefined,
                restricted ? undefined : issuedKey,
              );
              if (!durable) return;
              if ((state.pendingSignIns?.length ?? 0) >= PENDING_SIGN_IN_CAP) {
                throw new SignInPolicyError("Too many pending sign-ins.");
              }
              const source = client.resolved ? canonicalAddress(client.address) : undefined;
              pending = {
                id: randomUUID(),
                userId: live.id,
                at,
                ...(source === undefined ? {} : { source }),
                device: deviceDescription(userAgent),
                ...(matched.kind === "recovery" && typeof body.recoveryCode === "string" && { recovery: {
                  hash: hashRecoveryCode(body.recoveryCode), secretTag: claims.secretTag,
                } }),
              };
              appendPendingSignIn(state, pending);
            }),
          );
        } catch (error) {
          if (messageKeyOf(error) === "err.badCode") {
            const event = await gate.failure({
              outcome: "factor_failed",
              address: client,
              userId: account.id,
              userAgent,
              deviceName,
            }, lockKey);
            return { kind: "wrong", event };
          }
          if (messageKeyOf(error) === "err.challengeExpired") {
            await guard.refusal({ outcome: "challenge_expired", address: client, userAgent });
            return { kind: "expired" };
          }
          throw error;
        }
        for (const sid of revoked) await ctx.stopOwnedPlayback(sid);
        const record = { outcome: "success" as const, address: client, userId: signedIn.id, userAgent, deviceName };
        let event: string | undefined;
        try {
          if (pending) {
            const marker = pending;
            try {
              const extra = matched.kind === "recovery"
                ? ctx.security?.stageEvent({ change: "recoverySignIn", accountId: signedIn.id })
                : undefined;
              event = await gate.issue(record, marker, extra);
            } catch (error) {
              // An ambiguous commit must leave the factor reserved until SQLite confirms its outcome.
              if (!await gate.issuanceExists(marker.id)) {
                if (marker.recovery) {
                  try {
                    await ctx.store.update((state) => settleSignIn(state, marker, false));
                  } catch {
                    log("WARN", "Recovery code rollback deferred until startup", {});
                  }
                }
                throw error;
              }
              event = client.resolved ? marker.id : undefined;
            }
            try {
              await ctx.store.update((state) => settleSignIn(state, marker, true));
            } catch {
              log("WARN", "A completed sign-in marker could not be cleared", {});
            }
          } else {
            event = await gate.record(record);
          }
        } catch (error) {
          if (!restricted) {
            await ctx.store.update((state) => compensateHandoff(state, {
              key: issuedKey,
              userId: signedIn.id,
              sid: issuedSid,
              expiresAt,
              ...previous,
            }, Date.now()));
          }
          throw error;
        }
        return {
          kind: "success",
          cookie: sessionCookie(
            token,
            claims.remember,
            ctx.isSecure(req),
            claims.remember ? Math.floor(lifetimeMs / 1000) : undefined,
          ),
          ...(deviceCredential ? { deviceCookie: deviceCookie(deviceCredential, ctx.isSecure(req)) } : {}),
          event,
          user: signedIn,
        };
      });
    } catch (error) {
      logins.release(sourceAttempt);
      logins.release(accountAttempt);
      if (error instanceof SignInPolicyError) return sendSignInUnavailable(res);
      throw error;
    }
    if (decision.kind === "banned") {
      logins.release(sourceAttempt);
      logins.release(accountAttempt);
      return sendSourceBan(res, decision.verdict);
    }
    if (decision.kind === "wrong") {
      // As on the password route: a lock keeps both reservations, like a wrong code.
      log("WARN", "Failed sign-in code", decision.locked ? {} : auditLogContext(decision.event, { username: account.username, from }));
      if (decision.spent) {
        log("WARN", "Sign-in challenge voided after repeated wrong codes", decision.locked ? {} : auditLogContext(decision.event, { username: account.username }));
      }
      return res.status(401).json({ error: "The code is wrong.", messageKey: "err.badCode" });
    }
    if (decision.kind === "expired") {
      logins.release(sourceAttempt);
      logins.release(accountAttempt);
      return res.status(401).json({ error: "The sign-in took too long. Enter your password again.", messageKey: "err.challengeExpired" });
    }
    logins.succeed(accountAttempt);
    logins.release(sourceAttempt);
    profileAttempts.succeed(decision.user.id);
    res.append("set-cookie", decision.cookie);
    if (decision.deviceCookie) res.append("set-cookie", decision.deviceCookie);
    const recoveryCodesLeft = matched?.kind === "recovery" ? decision.user.twoFactor?.recovery.length : undefined;
    log("INFO", "Sign-in", auditLogContext(
      decision.event,
      { username: decision.user.username },
      { remember: claims.remember, secondFactor: matched?.kind === "recovery" ? "recovery" : "totp" },
    ));
    if (recoveryCodesLeft !== undefined) {
      log("WARN", "Recovery code used", auditLogContext(decision.event, { username: decision.user.username }, { left: recoveryCodesLeft }));
    }
    res.json({
      username: decision.user.username,
      role: decision.user.role,
      mustChangePassword: Boolean(decision.user.mustChangePassword),
      twoFactor: true,
      twoFactorSetupRequired: twoFactorSetupRequired(decision.user, ctx.store.settings()),
      ...(recoveryCodesLeft === undefined ? {} : { recoveryCodesLeft }),
    });
  }));
  app.get("/api/auth/two-factor", (req, res) => {
    const user = ctx.currentUser(req);
    if (!user) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    res.json(twoFactorStatus(user, requiredFor(user, ctx.store.settings())));
  });
  app.post("/api/auth/two-factor/apps/setup", asyncRoute(async (req, res) => {
    const user = twoFactorAppsUser(req);
    const body = secondFactorBody(req.body);
    const attempt = reserveAccount(user.id);
    const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
    if (!await verifyPassword(currentPassword, user.passwordHash)) {
      failedTwoFactorCode(user);
      throw new AppError("The current password is wrong.", "err.wrongCurrentPassword");
    }
    if (!hasSecondFactorCode(body)) {
      accountFailures.release(attempt);
      throw new AppError("Enter a code from your authenticator app or a recovery code.", "err.codeRequired", 400);
    }
    const matched = matchFactor(user.twoFactor!, body);
    if (!matched) {
      failedTwoFactorCode(user);
      throw new AppError("The code is wrong.", "err.badCode", 400);
    }
    const secret = newTotpSecret();
    const setupId = `tfs_${randomBytes(16).toString("hex")}`;
    try {
      await serializePendingAdd(user.id, async () => {
        await ctx.store.update((state) => {
          const live = liveTwoFactorAppsUser(state, user);
          if (live.twoFactor!.apps.length >= MAX_TWO_FACTOR_APPS) {
            throw new AppError("An account can have at most five authenticator apps.", "err.twoFactorAppLimit", 409);
          }
          const spent = spendFactor(live.twoFactor!, matched, body);
          withUser(state, live.id, (current) => ({ ...current, twoFactor: spent }));
        });
        pendingAdds.set(user.id, {
          setupId,
          secret,
          userId: user.id,
          accountSecret: user.secret,
          expiresAt: Date.now() + SETUP_TTL_MS,
        });
      });
    } catch (error) {
      releaseUnlessWrongCode(attempt, error);
      throw error;
    }
    accountFailures.release(attempt);
    res.json({ setupId, secret, otpauthUri: otpauthUri(secret, user.username) });
  }));
  app.post("/api/auth/two-factor/apps", asyncRoute(async (req, res) => {
    const user = twoFactorAppsUser(req);
    const name = parseAppName(req.body?.name, { optional: false });
    const attempt = reserveAccount(user.id);
    const setupId = typeof req.body?.setupId === "string" ? req.body.setupId : "";
    if (typeof req.body?.code !== "string") {
      accountFailures.release(attempt);
      throw new AppError("Enter a code from your authenticator app or a recovery code.", "err.codeRequired", 400);
    }
    const code = req.body.code;
    let updatedUser!: UserRecord;
    let addedAppId = "";
    try {
      await serializePendingAdd(user.id, async () => {
        const pending = pendingAdds.get(user.id);
        if (!pending
          || pending.setupId !== setupId
          || pending.expiresAt <= Date.now()
          || pending.accountSecret !== user.secret) {
          if (pending
            && pending.setupId === setupId
            && pending.expiresAt <= Date.now()
            && pendingAdds.get(user.id) === pending) {
            pendingAdds.delete(user.id);
          }
          throw new AppError("The setup took too long. Start again.", "err.twoFactorSetupExpired", 410);
        }
        await update(
          { change: "appAdded", accountId: user.id },
          () => ctx.store.update((state) => {
          const live = liveTwoFactorAppsUser(state, user);
          // Checked again here: the confirmation may have waited in the write queue
          // past the moment the setup ran out.
          if (live.secret !== pending.accountSecret || pending.expiresAt <= Date.now()) {
            throw new AppError("The setup took too long. Start again.", "err.twoFactorSetupExpired", 410);
          }
          if (live.twoFactor!.apps.length >= MAX_TWO_FACTOR_APPS) {
            throw new AppError("An account can have at most five authenticator apps.", "err.twoFactorAppLimit", 409);
          }
          const step = verifyTotp(pending.secret, code, -1);
          if (step === undefined) {
            failedTwoFactorCode(user);
            throw new AppError("The code is wrong.", "err.badCode", 400);
          }
          addedAppId = newAppId(live.twoFactor!.apps);
          const addedAt = new Date().toISOString();
          const twoFactor = {
            ...live.twoFactor!,
            apps: [...live.twoFactor!.apps, {
              id: addedAppId,
              name,
              secret: pending.secret,
              addedAt,
              lastStep: step,
            }],
          };
          updatedUser = { ...live, twoFactor };
          withUser(state, live.id, () => updatedUser);
        }));
        if (pendingAdds.get(user.id) === pending) pendingAdds.delete(user.id);
      });
    } catch (error) {
      releaseUnlessWrongCode(attempt, error);
      throw error;
    }
    accountFailures.release(attempt);
    log("INFO", "Two-factor app added", { username: user.username, id: addedAppId });
    res.json(twoFactorStatus(updatedUser, requiredFor(updatedUser, ctx.store.settings())));
  }));
  app.delete("/api/auth/two-factor/apps/:id", asyncRoute(async (req, res) => {
    const user = twoFactorAppsUser(req);
    const id = req.params.id;
    if (!user.twoFactor!.apps.some((app) => app.id === id)) {
      throw new AppError("That authenticator app no longer exists.", "err.twoFactorAppMissing", 404);
    }
    if (user.twoFactor!.apps.length === 1) {
      throw new AppError("The last authenticator app cannot be removed. Turn off two-factor sign-in instead.", "err.twoFactorLastApp", 409);
    }
    const body = secondFactorBody(req.body);
    const attempt = reserveAccount(user.id);
    const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
    if (!await verifyPassword(currentPassword, user.passwordHash)) {
      failedTwoFactorCode(user);
      throw new AppError("The current password is wrong.", "err.wrongCurrentPassword");
    }
    if (!hasSecondFactorCode(body)) {
      accountFailures.release(attempt);
      throw new AppError("Enter a code from your authenticator app or a recovery code.", "err.codeRequired", 400);
    }
    const matched = matchFactor(user.twoFactor!, body);
    if (!matched) {
      failedTwoFactorCode(user);
      throw new AppError("The code is wrong.", "err.badCode", 400);
    }
    let updatedUser!: UserRecord;
    try {
      // Serialized with the add flow: an add the removed app approved must not finish later.
      await serializePendingAdd(user.id, async () => {
        await update(
          { change: "appRemoved", accountId: user.id },
          () => ctx.store.update((state) => {
          const live = liveTwoFactorAppsUser(state, user);
          const targets = live.twoFactor!.apps.filter((app) => app.id === id);
          if (targets.length === 0) {
            throw new AppError("That authenticator app no longer exists.", "err.twoFactorAppMissing", 404);
          }
          if (targets.length > 1) {
            throw new AppError("The authenticator app identifier is ambiguous.", "err.invalidRequest", 409);
          }
          if (live.twoFactor!.apps.length === 1) {
            throw new AppError("The last authenticator app cannot be removed. Turn off two-factor sign-in instead.", "err.twoFactorLastApp", 409);
          }
          const spent = spendFactor(live.twoFactor!, matched, body);
          const twoFactor = { ...spent, apps: spent.apps.filter((app) => app.id !== id) };
          updatedUser = { ...live, twoFactor };
          withUser(state, live.id, () => updatedUser);
        }));
        pendingAdds.delete(user.id);
      });
    } catch (error) {
      releaseUnlessWrongCode(attempt, error);
      throw error;
    }
    accountFailures.release(attempt);
    log("INFO", "Two-factor app removed", { username: user.username, id });
    res.json(twoFactorStatus(updatedUser, requiredFor(updatedUser, ctx.store.settings())));
  }));
  app.post("/api/auth/two-factor/setup", asyncRoute(async (req, res) => {
    const user = ctx.currentUser(req);
    if (!user) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    if (restrictedMode() && !twoFactorSetupRequired(user, ctx.store.settings())) throw new RestrictedError();
    if (user.child) throw new AppError("Child accounts cannot use two-factor sign-in.", "err.twoFactorNotForChild", 403);
    if (user.twoFactor) throw new AppError("Two-factor sign-in is already on.", "err.twoFactorAlreadyOn", 409);
    const attempt = reserveAccount(user.id);
    const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
    if (!await verifyPassword(currentPassword, user.passwordHash)) {
      throw new AppError("The current password is wrong.", "err.wrongCurrentPassword");
    }
    const secret = newTotpSecret();
    pendingSetups.set(user.id, { secret, expiresAt: Date.now() + SETUP_TTL_MS });
    accountFailures.release(attempt);
    res.json({ secret, otpauthUri: otpauthUri(secret, user.username) });
  }));
  app.post("/api/auth/two-factor/enable", asyncRoute(async (req, res) => {
    const user = ctx.currentUser(req);
    const rotated = ctx.currentSession(req);
    const deviceKey = ctx.currentDevice(req)?.key ?? (rotated ? deviceKeyOf(rotated) : undefined);
    if (!user) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    if (restrictedMode() && !twoFactorSetupRequired(user, ctx.store.settings())) throw new RestrictedError();
    const name = parseAppName(req.body?.name, { optional: true });
    const pending = pendingSetups.get(user.id);
    if (!pending || pending.expiresAt <= Date.now()) {
      pendingSetups.delete(user.id);
      throw new AppError("The setup took too long. Start again.", "err.twoFactorSetupExpired", 410);
    }
    const attempt = reserveAccount(user.id);
    const step = verifyTotp(pending.secret, typeof req.body?.code === "string" ? req.body.code : "", -1);
    if (step === undefined) {
      throw new AppError("The code is wrong.", "err.badCode", 400);
    }
    const codes = newRecoveryCodes();
    const nextSecret = randomBytes(32).toString("hex");
    const issuedSid = randomBytes(12).toString("base64url");
    const enabledAt = new Date().toISOString();
    try {
      // The first app counts too: whoever holds the session and the password could enrol their
      // own phone and leave the owner's recovery codes on screen for nobody.
      await update({ change: "appAdded", accountId: user.id }, () => ctx.store.update((state) => {
        const live = findUserById(state.users ?? [], user.id);
        if (!live || live.secret !== user.secret || (rotated && live.revoked?.[rotated.sid])) throw new AppError("Not signed in.", "err.notSignedIn", 401);
        if (live.child) throw new AppError("Child accounts cannot use two-factor sign-in.", "err.twoFactorNotForChild", 403);
        if (live.twoFactor) throw new AppError("Two-factor sign-in is already on.", "err.twoFactorAlreadyOn", 409);
        const unlock = live.unlock === "none" ? "password" as const : live.unlock;
        withUser(state, live.id, (current) => ({
          ...current,
          ...(unlock === undefined ? {} : { unlock }),
          secret: nextSecret,
          revoked: {},
          twoFactor: {
            enabledAt,
            recovery: codes.map(hashRecoveryCode),
            apps: [{
              id: newAppId([]),
              name,
              secret: pending.secret,
              addedAt: enabledAt,
              lastStep: step,
            }],
          },
          ...(live.unlock === "none" ? { permissionsVersion: current.permissionsVersion + 1 } : {}),
        }));
        if (rotated) {
          reissueDeviceSession(
            state,
            deviceKey,
            findUserById(state.users ?? [], live.id)!,
            rotated,
            issuedSid,
            Date.now(),
          );
        }
      }));
    } catch (error) {
      accountFailures.release(attempt);
      throw error;
    }
    accountFailures.release(attempt);
    pendingSetups.delete(user.id);
    if (rotated) sendRotatedSession(ctx, req, res, nextSecret, rotated, issuedSid);
    await ctx.stopUserSessions(user.id);
    log("INFO", "Two-factor sign-in turned on", { username: user.username });
    res.json({ recoveryCodes: codes });
  }));
  app.post("/api/auth/two-factor/recovery-codes", asyncRoute(async (req, res) => {
    const user = ctx.currentUser(req);
    if (!user) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    if (!user.twoFactor) throw new AppError("Two-factor sign-in is not on.", "err.twoFactorOff", 409);
    const attempt = reserveAccount(user.id);
    const body = { code: req.body?.code };
    const matched = matchFactor(user.twoFactor, body);
    if (matched?.kind !== "app") {
      throw new AppError("The code is wrong.", "err.badCode", 400);
    }
    const recoveryCodes = newRecoveryCodes();
    try {
      await update(
        { change: "recoveryCodes", accountId: user.id },
        () => ctx.store.update((state) => {
        const live = findUserById(state.users ?? [], user.id);
        if (!live || live.secret !== user.secret) throw new AppError("Not signed in.", "err.notSignedIn", 401);
        if (live.child) throw new AppError("Child accounts cannot use two-factor sign-in.", "err.twoFactorNotForChild", 403);
        if (!live.twoFactor) throw new AppError("Two-factor sign-in is not on.", "err.twoFactorOff", 409);
        const spent = spendFactor(live.twoFactor, matched, body);
        withUser(state, live.id, (current) => ({
          ...current,
          twoFactor: { ...spent, recovery: recoveryCodes.map(hashRecoveryCode) },
        }));
        // A newly generated set also invalidates codes reserved by unfinished sign-ins.
        for (const marker of state.pendingSignIns ?? []) {
          if (marker.userId === live.id) delete marker.recovery;
        }
      }));
    } catch (error) {
      releaseUnlessWrongCode(attempt, error);
      throw error;
    }
    accountFailures.release(attempt);
    log("INFO", "Recovery codes regenerated", { username: user.username });
    res.json({ recoveryCodes });
  }));
  app.delete("/api/auth/two-factor", asyncRoute(async (req, res) => {
    const user = ctx.currentUser(req);
    const rotated = ctx.currentSession(req);
    const deviceKey = ctx.currentDevice(req)?.key ?? (rotated ? deviceKeyOf(rotated) : undefined);
    const body = secondFactorBody(req.body);
    if (!user) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    if (!user.twoFactor) throw new AppError("Two-factor sign-in is not on.", "err.twoFactorOff", 409);
    if (requiredFor(user, ctx.store.settings())) {
      throw new AppError("Administrators on this server must keep two-factor sign-in on.", "err.twoFactorRequired", 409);
    }
    const attempt = reserveAccount(user.id);
    const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
    if (!await verifyPassword(currentPassword, user.passwordHash)) {
      throw new AppError("The current password is wrong.", "err.wrongCurrentPassword");
    }
    if (!hasSecondFactorCode(body)) {
      accountFailures.release(attempt);
      throw new AppError("Enter a code from your authenticator app or a recovery code.", "err.codeRequired", 400);
    }
    const matched = matchFactor(user.twoFactor, body);
    if (!matched) {
      throw new AppError("The code is wrong.", "err.badCode", 400);
    }
    const nextSecret = randomBytes(32).toString("hex");
    const issuedSid = randomBytes(12).toString("base64url");
    try {
      await update(
        { change: "twoFactorSelfOff", accountId: user.id },
        () => ctx.store.update((state) => {
        const live = findUserById(state.users ?? [], user.id);
        if (!live || live.secret !== user.secret || (rotated && live.revoked?.[rotated.sid])) throw new AppError("Not signed in.", "err.notSignedIn", 401);
        if (live.child) throw new AppError("Child accounts cannot use two-factor sign-in.", "err.twoFactorNotForChild", 403);
        if (!live.twoFactor) throw new AppError("Two-factor sign-in is not on.", "err.twoFactorOff", 409);
        if (requiredFor(live, state.settings)) {
          throw new AppError("Administrators on this server must keep two-factor sign-in on.", "err.twoFactorRequired", 409);
        }
        spendFactor(live.twoFactor, matched, body);
        withUser(state, live.id, (current) => {
          const { twoFactor: _removed, ...rest } = current;
          return { ...rest, ...(rest.unlock === "none" ? { unlock: "password" as const } : {}), secret: nextSecret, revoked: {} };
        });
        if (rotated) {
          reissueDeviceSession(
            state,
            deviceKey,
            findUserById(state.users ?? [], live.id)!,
            rotated,
            issuedSid,
            Date.now(),
          );
        }
      }));
    } catch (error) {
      releaseUnlessWrongCode(attempt, error);
      throw error;
    }
    accountFailures.release(attempt);
    if (rotated) sendRotatedSession(ctx, req, res, nextSecret, rotated, issuedSid);
    await ctx.stopUserSessions(user.id);
    log("INFO", "Two-factor sign-in turned off", { username: user.username });
    res.status(204).end();
  }));
  app.post("/api/auth/logout", asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const info = ctx.currentSession(req);
    const principal = ctx.currentDevice(req);
    if (!principal) {
      // Signing out with nothing to sign out of only clears what the client still holds, as before.
      res.append("set-cookie", clearedCookie());
      return res.status(204).end();
    }
    if (req.body?.everywhere && !info) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    if (logoutDenied(req.body)) throw new RestrictedError();
    const deviceOnly = !info;
    if (deviceOnly) assertDeviceMutation(req, principal);
    if (restrictedMode() && (deviceOnly || req.body?.device === true)) throw new RestrictedError();
    const key = principal.key;
    const account = info ? ctx.currentUser(req) : undefined;
    if (info && !account) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    const shown = parseDeviceCookie(parseCookies(req.headers.cookie)[DEVICE_COOKIE])?.secret;
    const everywhere = req.body?.everywhere === true;
    const wholeDevice = req.body?.device === true;
    const initialRecord = ctx.store.deviceAccounts()[key];
    const initialUsers = ctx.store.users();
    const initialActive = activeUserOf(initialRecord, initialUsers)
      ?? (info ? findUserById([...initialUsers], info.userId) : undefined);
    const initiallyMayLeave = !initialRecord || childMayLeave(
      initialRecord,
      initialUsers,
      Date.now(),
      (sid) => ctx.devices?.expiryOf(key, sid),
    );
    if (childPolicy(initialRecord, initialActive) && (everywhere || wholeDevice || !initiallyMayLeave)) {
      throw new AppError("This account may not do that.", "err.notAllowed", 403);
    }

    if (everywhere) {
      if (!info) throw new AppError("Not signed in.", "err.notSignedIn", 401);
      const nextSecret = randomBytes(32).toString("hex");
      let forgotDevice = false;
      await ctx.store.update((state) => {
        const live = findUserById(state.users ?? [], info.userId);
        if (!live || live.disabled || live.secret !== account!.secret || live.revoked?.[info.sid]) {
          throw new AppError("Not signed in.", "err.notSignedIn", 401);
        }
        const record = state.deviceAccounts?.[key];
        const users = state.users ?? [];
        const activeUser = activeUserOf(record, users) ?? findUserById(users, live.id);
        if (childPolicy(record, activeUser)) {
          throw new AppError("This account may not do that.", "err.notAllowed", 403);
        }
        withUser(state, info.userId, (user) => ({ ...user, secret: nextSecret, revoked: {} }));
        removeAccountFromDevices(state, info.userId, Date.now());
        forgotDevice = !state.deviceAccounts?.[key];
      });
      ctx.devices?.forgetAccount(info.userId, new Set(Object.keys(ctx.store.deviceAccounts())));
      await ctx.stopUserSessions(info.userId);
      log("INFO", "Signed out on all devices", { username: findUserById(ctx.store.users(), info.userId)?.username });
      res.append("set-cookie", clearedCookie());
      if (forgotDevice) res.append("set-cookie", clearedDeviceCookie());
      try {
        await ctx.forgetPush?.(info.userId, { all: true });
      } catch (error) {
        log("WARN", "Push subscription cleanup on sign-out failed", {
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      ctx.forgetMediaPlayback?.(info.userId);
      res.status(204).end();
      return;
    }

    let revoked: string[] = [];
    let leavingUserId: string | undefined;
    let leavingUsername: string | undefined;
    let remaining = 0;
    let recordLeft = false;
    await ctx.store.update((state) => {
      const now = Date.now();
      if (info) {
        const live = findUserById(state.users ?? [], info.userId);
        if (!live || live.disabled || live.secret !== account!.secret || live.revoked?.[info.sid]) {
          throw new AppError("Not signed in.", "err.notSignedIn", 401);
        }
      } else {
        const record = state.deviceAccounts?.[key];
        if (!record || !shown || !matchCredential(record, shown, now)) {
          throw new AppError("Not signed in.", "err.notSignedIn", 401);
        }
      }
      const record = state.deviceAccounts?.[key];
      const users = state.users ?? [];
      const activeUser = activeUserOf(record, users) ?? (info ? findUserById(users, info.userId) : undefined);
      const policy = childPolicy(record, activeUser);
      const mayLeave = record
        ? childMayLeave(record, users, now, (sid) => ctx.devices?.expiryOf(key, sid))
        : true;
      if (policy && (wholeDevice || !mayLeave)) {
        throw new AppError("This account may not do that.", "err.notAllowed", 403);
      }
      leavingUserId = info?.userId ?? record?.active?.userId;
      leavingUsername = leavingUserId ? findUserById(users, leavingUserId)?.username : undefined;
      revoked = leaveActive(
        state,
        key,
        now,
        record?.active ? ctx.devices?.expiryOf(key, record.active.sid) : undefined,
        info,
      );
      if (wholeDevice) {
        if (state.deviceAccounts) delete state.deviceAccounts[key];
        remaining = 0;
        recordLeft = false;
        return;
      }
      const currentRecord = state.deviceAccounts?.[key];
      if (currentRecord && leavingUserId) delete currentRecord.entries[leavingUserId];
      pruneRecord(state, key, now);
      const left = state.deviceAccounts?.[key];
      recordLeft = Boolean(left);
      remaining = left ? Object.keys(left.entries).length : 0;
    });

    res.append("set-cookie", clearedCookie());
    if (wholeDevice || !recordLeft) {
      res.append("set-cookie", clearedDeviceCookie());
      ctx.devices?.forget(key);
    }
    for (const sid of revoked) await ctx.stopOwnedPlayback(sid);
    try {
      if (leavingUserId && typeof req.body?.pushEndpoint === "string" && req.body.pushEndpoint.length <= 1000) {
        await ctx.forgetPush?.(leavingUserId, { endpoint: req.body.pushEndpoint });
      }
    } catch (error) {
      log("WARN", "Push subscription cleanup on sign-out failed", {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    if (leavingUserId) ctx.forgetMediaPlayback?.(leavingUserId);
    log("INFO", wholeDevice ? "Signed out of all accounts on this device" : "Sign-out", {
      username: leavingUsername ?? account?.username,
      userId: leavingUserId,
    });
    if (wholeDevice) res.status(204).end();
    else res.status(200).json({ remaining });
  }));
  app.post("/api/auth/device", asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const info = ctx.currentSession(req);
    const account = ctx.currentUser(req);
    if (!info || !account) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    assertUnrestricted();
    const principal = ctx.currentDevice(req);
    if (principal?.record && principal.credential) {
      res.status(204).end();
      return;
    }
    const key = deviceKeyOf(info);
    const shown = parseDeviceCookie(parseCookies(req.headers.cookie)[DEVICE_COOKIE])?.secret;
    const secret = newDeviceSecret();
    const hash = hashDeviceSecret(secret);
    const now = Date.now();
    let issueCookie = true;
    await ctx.store.update((state) => {
      const live = findUserById(state.users ?? [], account.id);
      if (!live || live.disabled || live.secret !== account.secret || live.revoked?.[info.sid]) {
        throw new AppError("Not signed in.", "err.notSignedIn", 401);
      }
      const existing = state.deviceAccounts?.[key];
      if (existing && shown && matchCredential(existing, shown, now)) {
        issueCookie = false;
        return false;
      }
      const record = ensureRecord(state, key, deviceDescription(req.get("user-agent")));
      if (!existing) {
        const slot = { userId: live.id, sid: info.sid, expiresAt: info.expiresAt, remember: info.remember };
        enterActive(state, key, live, slot, { renewEntry: slot.remember, proof: false }, now);
      }
      record.pending = [
        ...(record.pending ?? []),
        { hash, until: now + PENDING_CREDENTIAL_MS },
      ].slice(-MAX_PENDING_CREDENTIALS);
    });
    if (issueCookie) {
      // The browser receives this bearer credential in an HttpOnly cookie; the server stores only its SHA-256 hash.
      res.append("set-cookie", deviceCookie(deviceCookieValue(key, secret), ctx.isSecure(req)));
    }
    res.status(204).end();
  }));
  app.patch("/api/auth/password", asyncRoute(async (req, res) => {
    const account = ctx.currentUser(req);
    const rotated = ctx.currentSession(req);
    const deviceKey = ctx.currentDevice(req)?.key ?? (rotated ? deviceKeyOf(rotated) : undefined);
    if (!account) throw new AppError("No account has been created yet.", "err.noAccount");
    const body = secondFactorBody(req.body);
    const attempt = reserveAccount(account.id);
    const current = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
    if (!await verifyPassword(current, account.passwordHash)) throw new AppError("The current password is wrong.", "err.wrongCurrentPassword");
    let secondFactor: FactorMatch | undefined;
    if (account.twoFactor) {
      if (!hasSecondFactorCode(body)) {
        accountFailures.release(attempt);
        throw new AppError("Enter a code from your authenticator app or a recovery code.", "err.codeRequired", 400);
      }
      secondFactor = matchFactor(account.twoFactor, body);
      if (!secondFactor) {
        throw new AppError("The code is wrong.", "err.badCode", 400);
      }
    }
    const nextPassword = String(req.body.newPassword ?? "");
    try {
      checkNewPassword(nextPassword, account.role, true);
    } catch (error) {
      accountFailures.release(attempt);
      throw error;
    }
    const username = String(req.body.username ?? account.username).trim() || account.username;
    if (username.length < USERNAME_MIN) {
      accountFailures.release(attempt);
      throw new AppError(`The username needs at least ${USERNAME_MIN} characters.`, "auth.usernameTooShort");
    }
    let passwordHash: string;
    try {
      passwordHash = await hashPassword(nextPassword);
    } catch (error) {
      accountFailures.release(attempt);
      throw error;
    }
    // A new secret invalidates every token issued so far, other devices included.
    const nextSecret = randomBytes(32).toString("hex");
    const issuedSid = randomBytes(12).toString("base64url");
    // The password is the account's own now, so the administrator-set one and the block it
    // carried are gone with it.
    let updated!: UserRecord;
    try {
      await update(
        { change: "passwordChanged", accountId: account.id },
        () => ctx.store.update((state) => {
        const live = findUserById(state.users ?? [], account.id);
        // A device signed out from the list while the password was hashed must not come back
        // by rotating the secret; the same holds for turning two-step sign-in on or off.
        if (!live || live.secret !== account.secret || (rotated && live.revoked?.[rotated.sid])) throw new AppError("Not signed in.", "err.notSignedIn", 401);
        if (live.child) throw new AppError("This account may not do that.", "err.notAllowed", 403);
        // This endpoint renames as well as re-passwords, and a name is how somebody signs in.
        // Without this an account could take a name another one already answers to, and the
        // sign-in would hand the first match to both -- leaving the second unreachable.
        const taken = findUser(state.users ?? [], username);
        if (taken && taken.id !== account.id) throw new AppError("That username is already in use.", "err.usernameTaken", 409);
        withUser(state, account.id, (user) => {
          checkNewPassword(nextPassword, user.role, true);
          let twoFactor = user.twoFactor;
          if (twoFactor) {
            if (!secondFactor) throw new AppError("The code is wrong.", "err.badCode", 400);
            twoFactor = spendFactor(twoFactor, secondFactor, body);
          }
          const { desktopRecoveryKey: _oldKey, ...rest } = user;
          updated = {
            ...rest,
            username,
            passwordHash,
            secret: nextSecret,
            revoked: {},
            mustChangePassword: false,
            ...(twoFactor ? { twoFactor } : {}),
          };
          return updated;
        });
        if (rotated) {
          reissueDeviceSession(
            state,
            deviceKey,
            findUserById(state.users ?? [], live.id)!,
            rotated,
            issuedSid,
            Date.now(),
          );
        }
      }));
    } catch (error) {
      releaseUnlessWrongCode(attempt, error);
      throw error;
    }
    accountFailures.release(attempt);
    if (rotated) sendRotatedSession(ctx, req, res, nextSecret, rotated, issuedSid);
    // Rotating the secret stops the next request; a stream already open on another device
    // keeps reading its resource until the sweep reaches it.
    await ctx.stopUserSessions(account.id);
    log("INFO", "Credentials changed", { username });
    res.json({
      username,
      role: updated.role,
      mustChangePassword: false,
      twoFactor: Boolean(updated.twoFactor),
      twoFactorSetupRequired: twoFactorSetupRequired(updated, ctx.store.settings()),
    });
  }));
  app.patch("/api/auth/pin", asyncRoute(async (req, res) => {
    const account = ctx.currentUser(req);
    if (!account) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    const attempt = reserveAccount(account.id);
    if (!await verifyPassword(String(req.body?.currentPassword ?? ""), account.passwordHash)) {
      throw new AppError("The current password is wrong.", "err.wrongCurrentPassword");
    }
    const pin = req.body?.pin;
    if (pin !== null && (typeof pin !== "string" || !PIN_PATTERN.test(pin))) {
      accountFailures.release(attempt);
      throw new AppError("A PIN is 4 to 8 digits.", "err.pinFormat", 400);
    }
    let pinHash: string | undefined;
    try {
      pinHash = pin === null ? undefined : await hashPassword(pin);
    } catch (error) {
      accountFailures.release(attempt);
      throw error;
    }
    try {
      await ctx.store.update((state) => {
        const user = findUserById(state.users ?? [], account.id);
        if (!user || user.secret !== account.secret) throw new AppError("Not signed in.", "err.notSignedIn", 401);
        if (user.child) throw new AppError("This account may not do that.", "err.notAllowed", 403);
        withUser(state, account.id, (current) => {
          const { pinHash: _removed, ...rest } = current;
          return {
            ...rest,
            ...(pinHash ? { pinHash } : {}),
            ...(pin === null && current.unlock === "pin" ? { unlock: "password" as const } : {}),
          };
        });
      });
    } catch (error) {
      accountFailures.release(attempt);
      throw error;
    }
    accountFailures.release(attempt);
    profileAttempts.succeed(account.id);
    log("INFO", pin === null ? "PIN removed" : "PIN set", {
      actor: account.username,
      actorId: account.id,
      username: account.username,
      userId: account.id,
    });
    res.json({ hasPin: pin !== null });
  }));
  app.patch("/api/auth/unlock", asyncRoute(async (req, res) => {
    assertUnrestricted();
    const account = ctx.currentUser(req);
    if (!account) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    const attempt = reserveAccount(account.id);
    const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
    if (!await verifyPassword(currentPassword, account.passwordHash)) {
      throw new AppError("The current password is wrong.", "err.wrongCurrentPassword");
    }
    const unlock = req.body?.unlock;
    if (unlock !== "none" && unlock !== "pin") {
      accountFailures.release(attempt);
      throw new AppError("The unlock method is none or pin.", "err.invalidRequest", 400);
    }
    if (unlock === "none" && (account.role === "admin" || account.twoFactor)) {
      accountFailures.release(attempt);
      throw new AppError("This account cannot be opened without a secret.", "err.invalidRequest", 400);
    }
    try {
      await ctx.store.update((state) => {
        const live = findUserById(state.users ?? [], account.id);
        if (!live || live.secret !== account.secret || live.passwordHash !== account.passwordHash) {
          throw new AppError("Not signed in.", "err.notSignedIn", 401);
        }
        if (live.child) throw new AppError("This account may not do that.", "err.notAllowed", 403);
        if (unlock === "none" && (live.role === "admin" || live.twoFactor)) {
          throw new AppError("This account cannot be opened without a secret.", "err.invalidRequest", 400);
        }
        withUser(state, account.id, (user) => ({ ...user, unlock }));
      });
    } catch (error) {
      accountFailures.release(attempt);
      throw error;
    }
    accountFailures.release(attempt);
    res.status(204).end();
  }));
  return { verifyAccount };
}

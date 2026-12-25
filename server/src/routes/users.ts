import type express from "express";
import { randomBytes } from "node:crypto";
import { DEFAULT_SESSION_DAYS, hashPassword, isSessionDays } from "../auth.js";
import { filterOverrides, permissionsOfRole, roleAfterEdit, roleForPermissions, roleRights, type RoleRecord } from "../account-roles.js";
import { removeAccountFromDevices } from "../device-accounts.js";
import { withholdAddonInstallation } from "../addon-installation.js";
import { AppError } from "../errors.js";
import { log } from "../logger.js";
import { profileAttempts } from "../profile-attempts.js";
import { assertStillAdmin } from "../roles.js";
import { isRemoteQualitySetting, remoteQualityInvalid, type RemoteQualitySetting } from "../remote-quality.js";
import { ResourceError } from "../media-resources.js";
import type { SecurityChange, SecurityEvent } from "../notifications/security-events.js";
import type { State } from "../store.js";
import type { TrackerProvider } from "../trackers/types.js";
import {
  assertAdminRemains, effectiveUnlock, emptyUserData, findUser, findUserById, newUserPermissions, newUserId,
  checkNewPassword, PIN_PATTERN, publicUser, USERNAME_MIN,
  type Role, type UserPermissions, type UserRecord,
} from "../users.js";
import { unknownRole } from "./account-roles.js";
import { asyncRoute, type RouteContext } from "./context.js";

export interface UsersDeps extends RouteContext {
  listOwner(id: string): string | undefined;
  listName(id: string): string | undefined;
  /** Everything one account holds, and its unfinished queue work with the partial files
   *  behind them. A deleted account has nothing to come back to, so its jobs are cancelled
   *  rather than paused. */
  deleteUserAccess(userId: string, avatar?: UserRecord["avatar"]): Promise<void>;
  /** What an edit took away: switching the account off goes entirely, losing the right to
   *  queue pauses only the queue behind it. */
  permissionsChanged(before: UserRecord, after: UserRecord): Promise<void>;
  trackerSummary(userId: string): Array<{ provider: TrackerProvider; serviceUserName: string; state: "ok" | "needs-sign-in" | "limit" }>;
  trackerDisconnect(userId: string, provider: TrackerProvider): Promise<void>;
}

/** Take one deleted account's id out of every grant list. Only deletion needs it: the id
 *  will never name anybody again, and ids are never reused, so what is left behind is a
 *  dangling reference rather than a grant waiting for its account to come back. */
const sweepGrants = (state: State, id: string): void => {
  state.libraries = (state.libraries ?? []).map((library) => library.visibleTo?.includes(id)
    ? { ...library, visibleTo: library.visibleTo.filter((entry) => entry !== id) }
    : library);
  state.addons = state.addons.map((addon) => addon.allowedUsers?.includes(id)
    ? { ...addon, allowedUsers: addon.allowedUsers.filter((entry) => entry !== id) }
    : addon);
  state.remoteLibraries = (state.remoteLibraries ?? []).map((library) => library.allowedUsers.includes(id)
    ? { ...library, allowedUsers: library.allowedUsers.filter((entry) => entry !== id) }
    : library);
};

/** Takes one account's library roles away. */
const dropLibraryRoles = (state: State, id: string): void => {
  const others = (userId: string) => userId !== id;
  state.libraries = (state.libraries ?? []).map((library) => filterOverrides(library, others));
  if (state.remoteLibraries) state.remoteLibraries = state.remoteLibraries.map((library) => filterOverrides(library, others));
};

export function registerUsersRoutes(app: express.Application, deps: UsersDeps): void {
  const { store, currentUser, deleteUserAccess, permissionsChanged, stopUserSessions, security } = deps;
  const update = <T>(
    event: SecurityEvent | undefined,
    change: () => Promise<T>,
  ): Promise<T> => event && security ? security.around(event, change) : change();

  /** The administrator the request speaks for. The role gate has already refused everybody
   *  else, so a request that names nobody is a bug rather than a case. */
  const actorOf = (req: express.Request): UserRecord => {
    const actor = currentUser(req);
    if (!actor) throw new ResourceError(401, "AUTH_REQUIRED");
    return actor;
  };

  const requireUser = (id: string): UserRecord => {
    const user = findUserById(store.users(), id);
    if (!user) throw new AppError("That account does not exist.", "err.unknownUser", 404);
    return user;
  };

  /** The account as the interface reads it: the public fields and what was granted to it. A
   *  grant list is how an ordinary user gets something, so an administrator's counts are
   *  zero: the lists they are still named on are dormant and grant nothing, and the role
   *  grants everything without them. */
  const deviceUsage = (users: readonly UserRecord[]) =>
    deps.devices ? { counts: deps.devices.counts(users), lastUse: deps.devices.lastUse(users) } : undefined;

  /** The latest of the sign-in, any signed-in device and the Stremio addon link. */
  const lastActive = (user: UserRecord, deviceLastUse: number | undefined): string | undefined => {
    const times = [user.lastSeenAt ? Date.parse(user.lastSeenAt) : NaN, deviceLastUse ?? NaN, deps.addonUse?.lastSeen(user) ?? NaN]
      .filter((time) => Number.isFinite(time));
    return times.length ? new Date(Math.max(...times)).toISOString() : undefined;
  };

  const view = (user: UserRecord, usage = deviceUsage(store.users())) => {
    const prefs = store.prefs(user.id);
    const remoteQuality = prefs.remoteQuality;
    const active = lastActive(user, usage?.lastUse.get(user.id));
    const addonListed = deps.addonUse?.view(user) ? 1 : 0;
    return {
      ...publicUser(user),
      ...(user.roleId === undefined ? {} : { roleId: user.roleId }),
      libraryRoles: [...store.libraries(), ...store.remoteLibraries()].flatMap((library) => {
        const roleId = library.roleOverrides?.[user.id];
        return roleId === undefined ? [] : [{ libraryId: library.id, roleId }];
      }),
      ...(user.homeList ? {
        homeList: user.homeList,
        ...(deps.listName(user.homeList) ? { homeListName: deps.listName(user.homeList) } : {}),
      } : {}),
      libraries: user.role === "admin" ? 0
        : store.libraries().filter((library) => (library.visibleTo ?? []).includes(user.id)).length,
      addons: user.role === "admin" ? 0
        : store.addons().filter((addon) => (addon.allowedUsers ?? []).includes(user.id)).length,
      remoteLibraries: user.role === "admin" ? 0
        : store.remoteLibraries().filter((library) => library.allowedUsers.includes(user.id)).length,
      trackers: deps.trackerSummary(user.id),
      ...(usage ? { deviceCount: (usage.counts.get(user.id) ?? 0) + addonListed } : {}),
      ...(active ? { lastActiveAt: active } : {}),
      ...(remoteQuality !== undefined ? { remoteQuality } : {}),
      ...(prefs.subtitleAutoSync !== undefined ? { subtitleAutoSync: prefs.subtitleAutoSync } : {}),
      ...(prefs.styledSubtitles !== undefined ? { styledSubtitles: prefs.styledSubtitles } : {}),
    };
  };

  /** One action, one line naming who did it and to whom, both by name and id: a hash in the
   *  log would make the line impossible to read back later. */
  const audit = (action: string, actor: UserRecord, target: Pick<UserRecord, "id" | "username">, extra: Record<string, unknown> = {}) =>
    log("INFO", action, { actor: actor.username, actorId: actor.id, username: target.username, userId: target.id, ...extra });

  /** Replaces the one record inside the list the state holds now; a whole array read before
   *  the write must never go back over a change that landed in between. */
  const withUser = (state: State, id: string, change: (user: UserRecord) => UserRecord) => {
    state.users = (state.users ?? []).map((user) => user.id === id ? change(user) : user);
  };

  const roleOf = (value: unknown): Role => {
    if (value === "admin" || value === "user") return value;
    throw new AppError("A role is either admin or user.", "err.invalidRequest", 400);
  };

  const flagOf = (value: unknown, name: string): boolean => {
    if (typeof value === "boolean") return value;
    throw new AppError(`${name} is either true or false.`, "err.invalidRequest", 400);
  };

  /** The rights an edit asks for, over the ones the account has now: a body that names one
   *  key leaves the other where it was. */
  const permissionsOf = (value: unknown, fallback: UserPermissions): UserPermissions => {
    if (value === undefined) return fallback;
    const wanted = value as Record<string, unknown>;
    return {
      downloadToLibrary: wanted.downloadToLibrary === undefined ? fallback.downloadToLibrary : flagOf(wanted.downloadToLibrary, "downloadToLibrary"),
      downloadToDevice: wanted.downloadToDevice === undefined ? fallback.downloadToDevice : flagOf(wanted.downloadToDevice, "downloadToDevice"),
    };
  };

  /** The role a body asks for by id. `permissions` is the older way to say the same, so naming
   *  both would leave open which one counts, and an administrator's comes from the switch. */
  const wantedRole = (body: Record<string, unknown> | undefined, custom: readonly RoleRecord[], role: Role) => {
    const roleId = body?.roleId;
    if (roleId === undefined) return undefined;
    if (typeof roleId !== "string" || body?.permissions !== undefined || role === "admin") {
      throw new AppError("Name either a role or the permissions, and neither for an administrator.", "err.invalidRequest", 400);
    }
    const held = roleRights(roleId, custom);
    if (!held) throw unknownRole();
    return { roleId, permissions: permissionsOfRole(held) };
  };

  app.get("/api/users", (req, res) => {
    const users = store.users();
    const usage = deviceUsage(users);
    res.json(users.map((user) => view(user, usage)));
  });

  app.get("/api/users/two-factor-requirement", (_req, res) => {
    res.json({ required: store.settings().requireAdminTwoFactor === true });
  });

  app.put("/api/users/two-factor-requirement", asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    const required = req.body?.required;
    if (typeof required !== "boolean") throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    const wasRequired = store.settings().requireAdminTwoFactor === true;
    const event = required === false && wasRequired
      ? { change: "twoFactorRequirementOff" as const, accountId: actor.id }
      : undefined;
    await update(event, () => store.update((state) => {
      assertStillAdmin(state.users ?? [], actor);
      const live = findUserById(state.users ?? [], actor.id);
      if (required && !live?.twoFactor) {
        throw new AppError("Turn on two-factor sign-in for your own account first.", "err.twoFactorSelfFirst", 409);
      }
      if (required) state.settings.requireAdminTwoFactor = true;
      else delete state.settings.requireAdminTwoFactor;
    }));
    audit("Two-factor requirement changed", actor, actor, { required });
    res.json({ required });
  }));

  app.post("/api/users", asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    const username = String(req.body?.username ?? "").trim();
    if (username.length < USERNAME_MIN) throw new AppError(`The username needs at least ${USERNAME_MIN} characters.`, "auth.usernameTooShort");
    const password = String(req.body?.password ?? "");
    const role = req.body?.role === undefined ? "user" : roleOf(req.body.role);
    checkNewPassword(password, role);
    const child = req.body?.child === undefined ? false : flagOf(req.body.child, "child");
    const catalogue = req.body?.catalogue === undefined ? false : flagOf(req.body.catalogue, "catalogue");
    if (role === "admin" && child) {
      throw new AppError("An administrator cannot be a child account.", "err.invalidRequest", 400);
    }
    const permissions = wantedRole(req.body, store.roles(), role)?.permissions ?? permissionsOf(req.body?.permissions, newUserPermissions());
    const record: UserRecord = {
      id: newUserId(store.users().map((user) => user.id)),
      username,
      passwordHash: await hashPassword(password),
      secret: randomBytes(32).toString("hex"),
      role,
      child,
      catalogue: child && catalogue,
      createdAt: new Date().toISOString(),
      permissions,
      roleId: roleForPermissions(permissions),
      permissionsVersion: 0,
    };
    await update(role === "admin" ? { change: "adminCreated", accountId: record.id } : undefined, () => store.update((state) => {
      assertStillAdmin(state.users ?? [], actor);
      // Inside the mutator, like every other refusal that reads the list: a name taken in the
      // window between a check before the write and the write itself must not slip through.
      if (findUser(state.users ?? [], username)) {
        throw new AppError("That username is already in use.", "err.usernameTaken", 409);
      }
      state.users = [...(state.users ?? []), record];
      // Read again: the role may have been changed or deleted while the password was hashed.
      Object.assign(record, wantedRole(req.body, state.roles ?? [], role));
      // An account with nothing written for it answers the built-in defaults, which are
      // English: on a Czech install the person would sign in for the first time and find the
      // interface in a language nobody here chose. First run seeds this from the language
      // picked there; an account made in the dashboard takes the same guess from whoever is
      // making it, and can change all three in Settings afterwards.
      const chosen = store.prefs(actor.id).uiLanguage;
      state.userData = {
        ...(state.userData ?? {}),
        [record.id]: { ...emptyUserData(), prefs: { uiLanguage: chosen, audioLanguage: chosen, subtitleLanguage: chosen } },
      };
    }));
    audit("Account created", actor, record, { role: record.role, roleId: record.roleId });
    res.status(201).json(view(record));
  }));

  app.patch("/api/users/:id", asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    const id = String(req.params.id);
    const targetBefore = requireUser(id);
    const role = req.body?.role === undefined ? undefined : roleOf(req.body.role);
    const disabled = req.body?.disabled === undefined ? undefined : flagOf(req.body.disabled, "disabled");
    const child = req.body?.child === undefined ? undefined : flagOf(req.body.child, "child");
    const catalogue = req.body?.catalogue === undefined ? undefined : flagOf(req.body.catalogue, "catalogue");
    const homeListValue = req.body?.homeList;
    if (homeListValue !== undefined && homeListValue !== null && typeof homeListValue !== "string") {
      throw new AppError("Choose one of your own lists for a child account.", "err.homeListInvalid", 400);
    }
    const homeList = homeListValue as string | null | undefined;
    const sessionDays = req.body?.sessionDays === undefined
      ? undefined
      : isSessionDays(req.body.sessionDays)
        ? req.body.sessionDays
        : (() => {
          throw new AppError(
            "The sign-in lifetime is 1, 7, 30, 90 or 365 days, or 0 for no limit.",
            "err.invalidRequest",
            400,
          );
        })();
    const unlockValue = req.body?.unlock;
    if (unlockValue !== undefined && unlockValue !== "none" && unlockValue !== "pin") {
      throw new AppError("The unlock method is none or pin.", "err.invalidRequest", 400);
    }
    const unlock = unlockValue as "none" | "pin" | undefined;
    const remoteQuality = req.body?.remoteQuality as RemoteQualitySetting | null | undefined;
    if (remoteQuality !== undefined && remoteQuality !== null && !isRemoteQualitySetting(remoteQuality)) {
      throw remoteQualityInvalid();
    }
    const subtitleAutoSync = req.body?.subtitleAutoSync;
    if (subtitleAutoSync !== undefined && typeof subtitleAutoSync !== "boolean") {
      throw new AppError("The automatic subtitle timing setting is either true or false.", "err.invalidRequest", 400);
    }
    const styledSubtitles = req.body?.styledSubtitles;
    if (styledSubtitles !== undefined && typeof styledSubtitles !== "boolean") {
      throw new AppError("The styled subtitles setting is either true or false.", "err.invalidRequest", 400);
    }
    const switches = {
      ...(subtitleAutoSync === undefined ? {} : { subtitleAutoSync }),
      ...(styledSubtitles === undefined ? {} : { styledSubtitles }),
    } as { subtitleAutoSync?: boolean; styledSubtitles?: boolean };
    const switched = Object.keys(switches) as Array<keyof typeof switches>;
    const onlyPreferences = (remoteQuality !== undefined || switched.length > 0)
      && Object.keys(req.body ?? {}).every((key) => key === "remoteQuality" || key in switches);
    // The body's rights are refused here; a key it leaves out keeps the value the record has
    // when the write lands, so the fallback is taken from the record inside the mutator.
    if (req.body?.permissions !== undefined) permissionsOf(req.body.permissions, newUserPermissions());
    let changed = false;
    // The record on either side of the write, read from the state the write lands on: the
    // sweep below needs the transition that really happened, not an earlier read.
    let before!: UserRecord;
    let after!: UserRecord;
    let profileChanged = false;
    let cleanupDevices = false;
    let setChildLatch = false;
    let remoteQualityChanged = false;
    let switchesChanged = false;
    const securityChange: SecurityChange | undefined =
      role === "admin" && targetBefore.role === "user"
        ? "adminPromoted"
        : role === "user" && targetBefore.role === "admin"
          ? "adminDemoted"
          : disabled === true && targetBefore.role === "admin" && !targetBefore.disabled
            ? "adminDisabled"
            : disabled === false && targetBefore.role === "admin" && targetBefore.disabled
              ? "adminEnabled"
              : undefined;
    await update(
      securityChange ? { change: securityChange, accountId: id } : undefined,
      () => store.update((state) => {
      if (remoteQuality !== undefined || switched.length) assertStillAdmin(state.users ?? [], actor);
      const current = findUserById(state.users ?? [], id);
      if (!current) throw new AppError("That account does not exist.", "err.unknownUser", 404);
      before = current;
      // Inside the mutator, where the list cannot move under the count: checking before the
      // await would let two concurrent demotions each see two administrators and each take
      // one away.
      if (role === "user") assertAdminRemains(state.users ?? [], { kind: "demote", id });
      if (disabled ?? Boolean(current.disabled)) assertAdminRemains(state.users ?? [], { kind: "disable", id });
      withUser(state, id, (user) => {
        const nextRole = role ?? user.role;
        const requestedChild = child === undefined ? user.role === "user" && Boolean(user.child) : child;
        const nextChild = nextRole === "admin" ? false : requestedChild;
        if (typeof homeList === "string" && (!nextChild || deps.listOwner(homeList) !== actor.id)) {
          throw new AppError("Choose one of your own lists for a child account.", "err.homeListInvalid", 400);
        }
        if (nextRole === "admin" && child === true) {
          throw new AppError("An administrator cannot be a child account.", "err.invalidRequest", 400);
        }
        const requestedCatalogue = catalogue === undefined ? user.role === "user" && Boolean(user.catalogue) : catalogue;
        const nextCatalogue = nextChild && requestedCatalogue;
        const requestedUnlock = unlock ?? user.unlock;
        let nextUnlock = requestedUnlock;
        if (unlock === "none" && user.twoFactor) {
          throw new AppError("An account with two-factor sign-in cannot be opened without a secret.", "err.unlockNeedsSecret", 400);
        }
        if (nextRole === "admin" && requestedUnlock === "none") {
          if (unlock === "none") {
            throw new AppError("An administrator cannot be opened without a secret.", "err.invalidRequest", 400);
          }
          nextUnlock = "pin";
        }
        const wanted = wantedRole(req.body, state.roles ?? [], nextRole);
        const permissions = wanted?.permissions ?? permissionsOf(req.body?.permissions, user.permissions);
        // Switching an account off rotates its secret, so every token it holds stops working
        // for good. Without that the refusal lasts exactly as long as the switch: the old
        // cookie starts answering again the moment somebody switches the account back on, and
        // the device it was taken away from is back in without signing in.
        const cutOff = disabled === true && !user.disabled;
        const next: UserRecord = {
          ...user,
          ...(role ? { role } : {}),
          ...(disabled === undefined ? {} : { disabled }),
          child: nextChild,
          catalogue: nextCatalogue,
          // The same reason as in the password route below: a child cannot pay that debt.
          ...(nextChild && user.mustChangePassword ? { mustChangePassword: false } : {}),
          ...(nextUnlock === undefined ? {} : { unlock: nextUnlock }),
          ...(cutOff ? { secret: randomBytes(32).toString("hex"), revoked: {} } : {}),
          permissions,
          roleId: wanted?.roleId ?? roleAfterEdit(user, { role: nextRole, permissions }),
        };
        if (homeList === null) delete next.homeList;
        else if (homeList !== undefined) next.homeList = homeList;
        if (nextChild || cutOff) delete next.desktopRecoveryKey;
        if (nextChild && !user.child) withholdAddonInstallation(next);
        if (sessionDays === DEFAULT_SESSION_DAYS) delete next.sessionDays;
        else if (sessionDays !== undefined) next.sessionDays = sessionDays;
        profileChanged = effectiveUnlock(next) !== effectiveUnlock(user);
        changed = next.role !== user.role
          || next.roleId !== user.roleId
          || Boolean(next.disabled) !== Boolean(user.disabled)
          || next.child !== Boolean(user.child)
          || next.catalogue !== Boolean(user.catalogue)
          || next.permissions.downloadToLibrary !== user.permissions.downloadToLibrary
          || next.permissions.downloadToDevice !== user.permissions.downloadToDevice;
        cleanupDevices = cutOff || (disabled === true && next.disabled === true);
        setChildLatch = child === true && nextChild;
        return changed ? { ...next, permissionsVersion: user.permissionsVersion + 1 } : next;
      });
      if (role === "admin" && before.role !== "admin") dropLibraryRoles(state, id);
      if (setChildLatch) {
        for (const record of Object.values(state.deviceAccounts ?? {})) {
          if (record.active?.userId === id) record.childLatch = true;
        }
      }
      if (remoteQuality !== undefined) {
        const data = state.userData?.[id] ?? emptyUserData();
        if (data.prefs.remoteQuality !== (remoteQuality === null ? undefined : remoteQuality)) {
          const prefs = { ...data.prefs };
          if (remoteQuality === null) delete prefs.remoteQuality;
          else prefs.remoteQuality = remoteQuality;
          state.userData = { ...(state.userData ?? {}), [id]: { ...data, prefs } };
          remoteQualityChanged = true;
        }
      }
      if (switched.length) {
        const data = state.userData?.[id] ?? emptyUserData();
        if (switched.some((key) => data.prefs[key] !== switches[key])) {
          state.userData = { ...(state.userData ?? {}), [id]: { ...data, prefs: { ...data.prefs, ...switches } } };
          switchesChanged = true;
        }
      }
      if (cleanupDevices) removeAccountFromDevices(state, id, Date.now());
      after = findUserById(state.users ?? [], id)!;
      if (onlyPreferences && !remoteQualityChanged && !switchesChanged) return false;
    }));
    // The account that stops being an administrator is no longer reached by the alert itself.
    if (securityChange === "adminDemoted" || securityChange === "adminDisabled") {
      await security?.farewellAccount(securityChange, id);
    }
    if (changed) await permissionsChanged(before, after);
    if (role && role !== before.role) audit("Account role changed", actor, after, { from: before.role, to: after.role });
    if (disabled !== undefined && disabled !== Boolean(before.disabled)) audit(disabled ? "Account disabled" : "Account enabled", actor, after);
    if (Boolean(after.child) !== Boolean(before.child) || Boolean(after.catalogue) !== Boolean(before.catalogue)) {
      audit("Child account changed", actor, after, {
        child: Boolean(after.child),
        catalogue: Boolean(after.catalogue),
      });
    }
    if (after.permissions.downloadToLibrary !== before.permissions.downloadToLibrary || after.permissions.downloadToDevice !== before.permissions.downloadToDevice) {
      audit("Account permissions changed", actor, after, { permissions: after.permissions });
    }
    if (after.roleId !== before.roleId) audit("Account rights role changed", actor, after, { from: before.roleId, to: after.roleId });
    const sessionDaysBefore = before.sessionDays ?? DEFAULT_SESSION_DAYS;
    const sessionDaysAfter = after.sessionDays ?? DEFAULT_SESSION_DAYS;
    if (sessionDaysAfter !== sessionDaysBefore) {
      audit("Account sign-in lifetime changed", actor, after, { from: sessionDaysBefore, to: sessionDaysAfter });
    }
    if (profileChanged) {
      audit("Account unlock changed", actor, after, { unlock: effectiveUnlock(after) });
    }
    res.json(view(after));
  }));

  /** An administrator choosing a password sets one two people know, so the account has to
   *  replace it before it browses or downloads again. */
  app.patch("/api/users/:id/password", asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    const id = String(req.params.id);
    const before = requireUser(id);
    const password = String(req.body?.password ?? "");
    checkNewPassword(password, before.role, true);
    const passwordHash = await hashPassword(password);
    const secret = randomBytes(32).toString("hex");
    await update(
      before.role === "admin" ? { change: "passwordReset", accountId: id } : undefined,
      () => store.update((state) => {
      assertStillAdmin(state.users ?? [], actor);
      // A child may not change its own password, so the one an administrator chose is final:
      // owing a change would lock the account out of everything, profile switching included.
      withUser(state, id, (user) => {
        checkNewPassword(password, user.role, true);
        const { desktopRecoveryKey: _removed, ...rest } = user;
        return { ...rest, passwordHash, secret, mustChangePassword: !user.child, revoked: {} };
      });
      removeAccountFromDevices(state, id, Date.now());
    }));
    // The new secret stops the next request; the sweep reaches the film, the device ticket
    // and the AirPlay grant already in flight on that account's devices. The administrator's
    // own session belongs to another secret and is left alone.
    //
    // Sessions, not the whole account: a reset changes which credential opens the door and
    // takes away no right, so the queue keeps running. Somebody whose password was reset
    // still has every permission they had, and a download to the server is not something
    // they are holding open. Switching the account off is the tool for taking that away.
    await stopUserSessions(id);
    audit("Account password reset", actor, before);
    res.json(view(requireUser(id)));
  }));

  app.patch("/api/users/:id/pin", asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    const id = String(req.params.id);
    requireUser(id);
    const pin = req.body?.pin;
    if (pin !== null && (typeof pin !== "string" || !PIN_PATTERN.test(pin))) {
      throw new AppError("A PIN is 4 to 8 digits.", "err.pinFormat", 400);
    }
    const pinHash = pin === null ? undefined : await hashPassword(pin);
    await store.update((state) => {
      assertStillAdmin(state.users ?? [], actor);
      if (!findUserById(state.users ?? [], id)) throw new AppError("That account does not exist.", "err.unknownUser", 404);
      withUser(state, id, (user) => {
        const { pinHash: _removed, ...rest } = user;
        return {
          ...rest,
          ...(pinHash ? { pinHash } : {}),
          ...(pin === null && user.unlock === "pin" ? { unlock: "password" as const } : {}),
        };
      });
    });
    profileAttempts.succeed(id);
    const updated = findUserById(store.users(), id)!;
    audit(pin === null ? "PIN removed" : "PIN set", actor, updated);
    res.json(view(updated));
  }));

  app.delete("/api/users/:id/two-factor", asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    const id = String(req.params.id);
    if (id === actor.id) {
      throw new AppError("You cannot turn off your own two-factor sign-in.", "err.invalidRequest", 409);
    }
    const before = requireUser(id);
    if (!before.twoFactor) throw new AppError("Two-factor sign-in is not on.", "err.twoFactorOff", 409);
    await update(
      before.role === "admin" ? { change: "twoFactorAdminOff", accountId: id } : undefined,
      () => store.update((state) => {
      assertStillAdmin(state.users ?? [], actor);
      withUser(state, id, (user) => {
        const { twoFactor: _removed, ...rest } = user;
        return {
          ...rest,
          ...(rest.unlock === "none" ? { unlock: "password" as const } : {}),
          secret: randomBytes(32).toString("hex"),
          revoked: {},
        };
      });
      removeAccountFromDevices(state, id, Date.now());
    }));
    await stopUserSessions(id);
    audit("Two-factor sign-in turned off by an administrator", actor, before);
    res.json(view(requireUser(id)));
  }));

  app.delete("/api/users/:id/trackers/:provider", asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    const id = String(req.params.id);
    const target = requireUser(id);
    const provider = String(req.params.provider);
    if (provider !== "trakt") throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    await deps.trackerDisconnect(id, provider);
    audit("Tracker link disconnected", actor, target, { provider });
    res.status(204).end();
  }));

  app.delete("/api/users/:id", asyncRoute(async (req, res) => {
    const actor = actorOf(req);
    const id = String(req.params.id);
    if (id === actor.id) throw new AppError("You cannot delete the account you are signed in with.", "err.cannotDeleteSelf", 409);
    const before = requireUser(id);
    let removed: UserRecord | undefined;
    await update(
      before.role === "admin" ? { change: "adminDeleted", accountId: id } : undefined,
      () => store.update((state) => {
      removed = findUserById(state.users ?? [], id);
      if (!removed) throw new AppError("That account does not exist.", "err.unknownUser", 404);
      assertAdminRemains(state.users ?? [], { kind: "delete", id });
      state.users = (state.users ?? []).filter((user) => user.id !== id);
      if (state.userData) delete state.userData[id];
      // A left-behind id is a dangling reference, and ids are never reused.
      sweepGrants(state, id);
      dropLibraryRoles(state, id);
      for (const connection of state.mediaConnections ?? []) if (connection.marksFrom === id) delete connection.marksFrom;
      removeAccountFromDevices(state, id, Date.now());
    }));
    // Before its destinations go with the account.
    if (before.role === "admin") await security?.farewellAccount("adminDeleted", id);
    await deleteUserAccess(id, removed!.avatar);
    audit("Account deleted", actor, removed!);
    res.status(204).end();
  }));
}

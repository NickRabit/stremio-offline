import { randomBytes } from "node:crypto";
import type { State } from "./store.js";
import { findUser, type UserRecord } from "./users.js";

/** Whether two states come from the same server: only then does today's access mean anything. */
export function sharesAccounts(today: Pick<State, "users">, backup: Pick<State, "users">): boolean {
  const ids = new Set((today.users ?? []).map(({ id }) => id));
  return (backup.users ?? []).some(({ id }) => ids.has(id));
}

/** The accounts of the backup that no longer exist here. */
export function returningAccounts(today: Pick<State, "users">, backup: Pick<State, "users">): UserRecord[] {
  const ids = new Set((today.users ?? []).map(({ id }) => id));
  return (backup.users ?? []).filter(({ id }) => !ids.has(id));
}

function freeName(name: string, taken: UserRecord[]): string {
  let free = name;
  for (let count = 2; findUser(taken, free); count += 1) free = `${name}-${count}`;
  return free;
}

/** Off, and with nothing that worked before it was deleted: switching it on again must not bring
 *  back a sign-in or a link somebody was relieved of. */
function switchedOff(user: UserRecord, taken: UserRecord[]): UserRecord {
  const { addonInstallationDigest: _digest, addonInstallationSecretTag: _tag, addonInstallationSealed: _sealed, desktopRecoveryKey: _key, ...rest } = user;
  return { ...rest, username: freeName(user.username, taken), disabled: true, secret: randomBytes(32).toString("hex"), revoked: {} };
}

/** Who may open a library or use an addon. Today's answer counts for everybody who has an account
 *  today: what was taken away stays away, and what was given since is not lost. */
function openTo(existing: Set<string>, today: string[] | undefined, backup: string[] | undefined): string[] {
  return [...(backup ?? []).filter((id) => !existing.has(id)), ...(today ?? []).filter((id) => existing.has(id))];
}

function withRolesOfToday<T extends { roleOverrides?: Record<string, string> }>(existing: Set<string>, today: T, backup: T): T {
  const { roleOverrides, ...rest } = backup;
  const roles = Object.fromEntries([
    ...Object.entries(roleOverrides ?? {}).filter(([id]) => !existing.has(id)),
    ...Object.entries(today.roleOverrides ?? {}).filter(([id]) => existing.has(id)),
  ]);
  return (Object.keys(roles).length ? { ...rest, roleOverrides: roles } : rest) as T;
}

/** The records of the backup, each paired with the same one of today when there still is one. */
const paired = <T>(backup: T[], today: T[] | undefined, idOf: (item: T) => string, merge: (today: T, backup: T) => T): T[] => {
  const live = new Map((today ?? []).map((item) => [idOf(item), item]));
  return backup.map((item) => { const now = live.get(idOf(item)); return now ? merge(now, item) : item; });
};

/** The state of a backup with the accounts, and everything that signs somebody in, as they are
 *  today. Applying it twice changes nothing more, so an interrupted restore can repeat it. */
export function withAccountsOfToday(today: State, backup: State): State {
  const { envReset: _reset, ...base } = backup;
  const merged: State = { ...base, ...(today.envReset ? { envReset: today.envReset } : {}) };
  if (!sharesAccounts(today, backup)) return merged;

  const users = [...today.users ?? []];
  for (const user of returningAccounts(today, backup)) users.push(switchedOff(user, users));
  merged.users = users;

  const roles = new Map([...backup.roles ?? [], ...today.roles ?? []].map((role) => [role.id, role]));
  if (roles.size) merged.roles = [...roles.values()];

  const existing = new Set((today.users ?? []).map(({ id }) => id));
  merged.userData = Object.fromEntries(users.flatMap(({ id }) => {
    const held = backup.userData?.[id] ?? today.userData?.[id];
    if (!held) return [];
    const { calendarFeedToken: _token, ...data } = held;
    const token = existing.has(id) ? today.userData?.[id]?.calendarFeedToken : undefined;
    return [[id, token ? { ...data, calendarFeedToken: token } : data]];
  }));

  if (backup.libraries) {
    merged.libraries = paired(backup.libraries, today.libraries, ({ id }) => id, (now, then) => {
      const visibleTo = openTo(existing, now.visibleTo, then.visibleTo);
      return withRolesOfToday(existing, now, { ...then, ...(then.visibleTo || visibleTo.length ? { visibleTo } : {}) });
    });
  }
  if (backup.remoteLibraries) {
    merged.remoteLibraries = paired(backup.remoteLibraries, today.remoteLibraries, ({ id }) => id, (now, then) =>
      withRolesOfToday(existing, now, { ...then, allowedUsers: openTo(existing, now.allowedUsers, then.allowedUsers) }));
  }
  if (backup.addons) {
    merged.addons = paired(backup.addons, today.addons, ({ key }) => key, (now, then) => {
      const allowedUsers = openTo(existing, now.allowedUsers, then.allowedUsers);
      return { ...then, ...(then.allowedUsers || allowedUsers.length ? { allowedUsers } : {}) };
    });
  }
  const { requireAdminTwoFactor: _rule, ...settings } = backup.settings ?? {};
  merged.settings = { ...settings, ...(today.settings?.requireAdminTwoFactor ? { requireAdminTwoFactor: true } : {}) } as State["settings"];

  for (const key of ["deviceAccounts", "legacySeeds", "deviceAccountsMigratedAt"] as const) {
    if (today[key] === undefined) delete merged[key];
    else Object.assign(merged, { [key]: today[key] });
  }
  delete merged.pendingSignIns;
  delete merged.pendingPolicyCleanups;
  return merged;
}

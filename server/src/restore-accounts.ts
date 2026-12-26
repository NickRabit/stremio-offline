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

  for (const key of ["deviceAccounts", "legacySeeds", "deviceAccountsMigratedAt"] as const) {
    if (today[key] === undefined) delete merged[key];
    else Object.assign(merged, { [key]: today[key] });
  }
  delete merged.pendingSignIns;
  delete merged.pendingPolicyCleanups;
  return merged;
}

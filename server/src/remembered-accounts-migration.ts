import type { SessionInfo } from "./auth.js";
import { ensureRecord, enterActive } from "./device-accounts.js";
import { deviceKeyOf, secretTag, type DeviceRegistry } from "./devices.js";
import type { Store } from "./store.js";
import { findUserById, type UserRecord } from "./users.js";

export const LEGACY_SEED_MS = 30 * 24 * 60 * 60 * 1000;

const switcherGroup = (users: readonly UserRecord[], callerId: string): UserRecord[] => {
  const caller = findUserById([...users], callerId);
  if (!caller?.switcher || caller.disabled || caller.mustChangePassword) return [];
  return users.filter((user) => user.switcher === true && !user.disabled && !user.mustChangePassword);
};

const oldUnlock = (user: UserRecord): "none" | "pin" | "password" => {
  if (user.unlock === "none" && user.role !== "admin" && !user.twoFactor) return "none";
  if (user.unlock === "pin" && user.pinHash) return "pin";
  return "password";
};

const switchTargets = (users: readonly UserRecord[], callerId: string): UserRecord[] => {
  const group = switcherGroup(users, callerId);
  const caller = group.find((user) => user.id === callerId);
  if (!caller?.child) return group;
  return group.filter((user) =>
    user.id === caller.id
    || (!user.child && oldUnlock(user) !== "none"));
};

export async function migrateRememberedAccounts(
  store: Store,
  devices: DeviceRegistry,
  now = Date.now(),
): Promise<void> {
  if (store.deviceAccountsMigratedAt()) return;
  await store.update((state) => {
    if (state.deviceAccountsMigratedAt) return false;
    const users = state.users ?? [];
    const seeds = { ...(state.legacySeeds ?? {}) };
    for (const row of devices.validRows(users)) {
      const user = findUserById(users, row.userId);
      if (!user?.switcher) continue;
      seeds[row.key] = {
        activeUserId: row.userId,
        userIds: switchTargets(users, row.userId)
          .map((target) => target.id)
          .filter((userId) => userId !== row.userId),
        until: now + LEGACY_SEED_MS,
      };
    }
    state.legacySeeds = seeds;
    state.deviceAccountsMigratedAt = new Date(now).toISOString();
  });
}

export async function consumeLegacySeed(
  store: Store,
  session: SessionInfo,
  user: UserRecord,
  description: string,
  now = Date.now(),
): Promise<boolean> {
  const key = deviceKeyOf(session);
  if (store.deviceAccounts()[key] || !store.legacySeeds()[key]) return false;
  let consumed = false;
  await store.update((state) => {
    const live = findUserById(state.users ?? [], session.userId);
    if (!live || live.disabled || live.secret !== user.secret
      || live.revoked?.[session.sid] || session.expiresAt <= now) return false;
    if (state.deviceAccounts?.[key] || !state.legacySeeds?.[key]) return false;
    const seed = state.legacySeeds[key]!;
    delete state.legacySeeds[key];
    if (!Object.keys(state.legacySeeds).length) delete state.legacySeeds;
    consumed = true;
    if (seed.activeUserId !== session.userId || seed.until <= now) return;

    const record = ensureRecord(state, key, description);
    enterActive(
      state,
      key,
      live,
      {
        userId: live.id,
        sid: session.sid,
        expiresAt: session.expiresAt,
        remember: session.remember,
      },
      { renewEntry: session.remember, proof: false },
      now,
    );
    if (!session.remember) return;
    for (const userId of seed.userIds) {
      if (userId === live.id) continue;
      const remembered = findUserById(state.users ?? [], userId);
      if (!remembered || remembered.disabled) continue;
      record.entries[remembered.id] = {
        secretTag: secretTag(remembered.secret),
        expiresAt: seed.until,
        addedAt: now,
        legacy: true,
      };
    }
  });
  return consumed;
}

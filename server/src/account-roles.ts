import { randomBytes } from "node:crypto";
import type { UserPermissions, UserRecord } from "./users.js";

/** Named roles made of rights; docs/roles-permissions-spec.md, part A. `UserRecord.role` stays
 *  the administrator switch, and a role here says what an ordinary account may do. */
export type AccountRight = keyof UserPermissions;
export type LibraryRight = "editMetadata" | "manageFiles";
export type RoleRights = Readonly<UserPermissions & Record<LibraryRight, boolean>>;

const rights = (downloadToLibrary: boolean, downloadToDevice: boolean, library = false): RoleRights =>
  Object.freeze({ downloadToLibrary, downloadToDevice, editMetadata: library, manageFiles: library });

/** The first four cover every pair of the two download permissions an account could hold before
 *  there were roles, so no account changes what it may do by getting one. */
export const BUILT_IN_ROLES = {
  viewer: rights(false, true),
  downloader: rights(true, true),
  "watch-only": rights(false, false),
  "library-downloads": rights(true, false),
  "library-manager": rights(true, true, true),
} as const;
export type BuiltInRoleId = keyof typeof BUILT_IN_ROLES;

/** A role an administrator made. */
export interface RoleRecord { id: string; name: string; rights: RoleRights }

export const CUSTOM_ROLE_ID = /^role_[0-9a-f]{8}$/;
export const CUSTOM_ROLES_MAX = 20;
export const ROLE_NAME_MAX = 40;
export const RIGHTS = ["downloadToLibrary", "downloadToDevice", "editMetadata", "manageFiles"] as const;

export function newRoleId(taken: Iterable<string>): string {
  const used = new Set(taken);
  let id = `role_${randomBytes(4).toString("hex")}`;
  while (used.has(id)) id = `role_${randomBytes(4).toString("hex")}`;
  return id;
}

/** The stored roles as they may be used. A damaged one is left out, which gives its accounts
 *  nothing in a library. */
export const readRoles = (value: unknown): RoleRecord[] => {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((entry: Partial<RoleRecord> | null) => {
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !CUSTOM_ROLE_ID.test(entry.id) || seen.has(entry.id)) return [];
    if (typeof entry.name !== "string" || !entry.name || !entry.rights || typeof entry.rights !== "object") return [];
    seen.add(entry.id);
    const held = entry.rights;
    return [{
      id: entry.id, name: entry.name,
      rights: {
        downloadToLibrary: held.downloadToLibrary === true, downloadToDevice: held.downloadToDevice === true,
        editMetadata: held.editMetadata === true, manageFiles: held.manageFiles === true,
      },
    }];
  });
};

/** Own keys only: the id comes from state.json, and `constructor` must not name a role. */
export const roleRights = (roleId: string | undefined, custom: readonly RoleRecord[] = []): RoleRights | undefined => {
  if (roleId === undefined) return undefined;
  if (Object.hasOwn(BUILT_IN_ROLES, roleId)) return BUILT_IN_ROLES[roleId as BuiltInRoleId];
  return custom.find((role) => role.id === roleId)?.rights;
};

/** The two download rights of a role, as the copy kept on the account. */
export const permissionsOfRole = (held: RoleRights): UserPermissions =>
  ({ downloadToLibrary: held.downloadToLibrary, downloadToDevice: held.downloadToDevice });

/** The role that grants exactly these downloads and nothing in a library. */
export const roleForPermissions = (permissions: UserPermissions): BuiltInRoleId =>
  permissions.downloadToLibrary
    ? permissions.downloadToDevice ? "downloader" : "library-downloads"
    : permissions.downloadToDevice ? "viewer" : "watch-only";

const samePermissions = (left: UserPermissions, right: UserPermissions) =>
  Boolean(left.downloadToLibrary) === Boolean(right.downloadToLibrary)
  && Boolean(left.downloadToDevice) === Boolean(right.downloadToDevice);

/** The role an account holds after an edit of its permissions or of the administrator switch.
 *  An administrator never keeps one with library rights, so that taking the switch away later
 *  does not quietly give back the right to delete. */
export const roleAfterEdit = (before: UserRecord, after: Pick<UserRecord, "role" | "permissions">): string =>
  before.roleId !== undefined && after.role !== "admin" && samePermissions(before.permissions, after.permissions)
    ? before.roleId
    : roleForPermissions(after.permissions);

/** Gives every stored account a role. `permissions` is the copy an older server reads and may
 *  have edited, so where the two disagree it wins: library rights can be lost that way, but
 *  nobody gets back a right that was taken from them. A role filled in depends on the record
 *  alone and needs no write; one that was `replaced` has to be written before anything is served.
 *  An administrator switch turned on and off again by an older server in between two loads leaves
 *  no trace, so such an account keeps its role. */
export function assignRoles(users: UserRecord[], custom: readonly RoleRecord[] = []): { users: UserRecord[]; replaced: string[] } {
  const replaced: string[] = [];
  return {
    users: users.map((user) => {
      if (!user.permissions) return user;
      const held = roleRights(user.roleId, custom);
      const plain = roleForPermissions(user.permissions);
      if (held && samePermissions(held, user.permissions) && (user.role !== "admin" || user.roleId === plain)) return user;
      if (user.roleId !== undefined) replaced.push(user.id);
      return { ...user, roleId: plain };
    }),
    replaced,
  };
}

/** The roles accounts hold in one library in place of their own, by account id. */
export type RoleOverrides = Record<string, string>;
interface HasOverrides { roleOverrides?: RoleOverrides }

/** The library with only the overrides `keep` allows; the same object when nothing changes. */
export function filterOverrides<T extends HasOverrides>(library: T, keep: (userId: string) => boolean): T {
  if (library.roleOverrides === undefined) return library;
  const entries = Object.entries(library.roleOverrides);
  const kept = entries.filter(([userId]) => keep(userId));
  if (kept.length === entries.length && kept.length) return library;
  const { roleOverrides: _removed, ...rest } = library;
  return (kept.length ? { ...rest, roleOverrides: Object.fromEntries(kept) } : rest) as T;
}

/** Drops what an older server could not: the library role of an account that is gone, became an
 *  administrator or no longer sees the library. An unknown role id stays, and gives nothing:
 *  without it the account's own role would answer, which may allow more. */
export function sweepOverrides<T extends HasOverrides>(libraries: T[], users: readonly UserRecord[], seenBy: (library: T) => readonly string[]): { libraries: T[]; changed: boolean } {
  const ordinary = new Set(users.filter((user) => user.role !== "admin").map((user) => user.id));
  const swept = libraries.map((library) => {
    if (library.roleOverrides === undefined) return library;
    const seen = new Set(seenBy(library));
    return filterOverrides(library, (userId) => ordinary.has(userId) && seen.has(userId));
  });
  return { libraries: swept, changed: swept.some((library, index) => library !== libraries[index]) };
}

/** The role is what grants an administrator, never the flags: those are for ordinary users, and
 *  a migrated administrator's may say anything. A child account has neither download right,
 *  whatever is stored: it comes back when the flag goes. */
export const hasDownloadRight = (user: Pick<UserRecord, "role" | "permissions" | "child">, right: AccountRight): boolean =>
  user.role === "admin" || (!user.child && user.permissions[right]);

/** The library a right is asked about: whether the account sees it, and the role it holds there
 *  in place of its own. */
export interface LibraryAccess { visible: boolean; roleId?: string }

export const libraryAccess = (library: HasOverrides, userId: string, visible: boolean): LibraryAccess => {
  const roleId = library.roleOverrides && Object.hasOwn(library.roleOverrides, userId) ? library.roleOverrides[userId] : undefined;
  return { visible, ...(roleId === undefined ? {} : { roleId }) };
};

/** Whether an account may do something in a library. Anything unknown -- no library, no role, a
 *  role this build does not have -- answers no. */
export const mayInLibrary = (
  user: Pick<UserRecord, "role" | "roleId" | "child" | "disabled" | "mustChangePassword">,
  right: LibraryRight,
  library: LibraryAccess | undefined,
  custom: readonly RoleRecord[] = [],
): boolean => {
  if (user.disabled || user.mustChangePassword) return false;
  if (user.role === "admin") return true;
  if (user.child || !library?.visible) return false;
  return roleRights(library.roleId ?? user.roleId, custom)?.[right] ?? false;
};

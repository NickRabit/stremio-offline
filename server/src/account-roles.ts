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
const BUILT_IN_ROLES = {
  viewer: rights(false, true),
  downloader: rights(true, true),
  "watch-only": rights(false, false),
  "library-downloads": rights(true, false),
  "library-manager": rights(true, true, true),
} as const;
export type BuiltInRoleId = keyof typeof BUILT_IN_ROLES;

/** Own keys only: the id comes from state.json, and `constructor` must not name a role. */
export const roleRights = (roleId: string | undefined): RoleRights | undefined =>
  roleId !== undefined && Object.hasOwn(BUILT_IN_ROLES, roleId) ? BUILT_IN_ROLES[roleId as BuiltInRoleId] : undefined;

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
export function assignRoles(users: UserRecord[]): { users: UserRecord[]; replaced: string[] } {
  const replaced: string[] = [];
  return {
    users: users.map((user) => {
      if (!user.permissions) return user;
      const held = roleRights(user.roleId);
      const plain = roleForPermissions(user.permissions);
      if (held && samePermissions(held, user.permissions) && (user.role !== "admin" || user.roleId === plain)) return user;
      if (user.roleId !== undefined) replaced.push(user.id);
      return { ...user, roleId: plain };
    }),
    replaced,
  };
}

/** The role is what grants an administrator, never the flags: those are for ordinary users, and
 *  a migrated administrator's may say anything. A child account has neither download right,
 *  whatever is stored: it comes back when the flag goes. */
export const hasDownloadRight = (user: Pick<UserRecord, "role" | "permissions" | "child">, right: AccountRight): boolean =>
  user.role === "admin" || (!user.child && user.permissions[right]);

/** The library a right is asked about: whether the account sees it, and the role it holds there
 *  in place of its own. */
export interface LibraryAccess { visible: boolean; roleId?: string }

/** Whether an account may do something in a library. Anything unknown -- no library, no role, a
 *  role this build does not have -- answers no. */
export const mayInLibrary = (
  user: Pick<UserRecord, "role" | "roleId" | "child" | "disabled" | "mustChangePassword">,
  right: LibraryRight,
  library: LibraryAccess | undefined,
): boolean => {
  if (user.disabled || user.mustChangePassword) return false;
  if (user.role === "admin") return true;
  if (user.child || !library?.visible) return false;
  return roleRights(library.roleId ?? user.roleId)?.[right] ?? false;
};

import { t, type Key } from "./i18n";
import type { AccountRole, RoleRights, UserAccount } from "./types";

export const ROLE_RIGHTS = [
  { right: "downloadToLibrary", label: "users.downloadToLibrary", hint: "users.downloadToLibraryHint" },
  { right: "downloadToDevice", label: "users.downloadToDevice", hint: "users.downloadToDeviceHint" },
  { right: "editMetadata", label: "roles.editMetadata", hint: "roles.editMetadataHint" },
  { right: "manageFiles", label: "roles.manageFiles", hint: "roles.manageFilesHint" },
] as const satisfies ReadonlyArray<{ right: keyof RoleRights; label: Key; hint: Key }>;

const BUILT_IN_NAMES: Record<string, Key> = {
  viewer: "roles.viewer",
  downloader: "roles.downloader",
  "watch-only": "roles.watchOnly",
  "library-downloads": "roles.libraryDownloads",
  "library-manager": "roles.libraryManager",
};

export const roleName = (role: Pick<AccountRole, "id" | "name">): string =>
  role.name ?? (Object.hasOwn(BUILT_IN_NAMES, role.id) ? t(BUILT_IN_NAMES[role.id]!) : role.id);

/** What the role allows, in one line. */
export const roleSummary = (role: AccountRole): string => {
  const allowed = ROLE_RIGHTS.filter(({ right }) => role.rights[right]).map(({ label }) => t(label));
  return allowed.length ? allowed.join(" · ") : t("roles.nothingMore");
};

export const accountRoleName = (account: UserAccount, roles: readonly AccountRole[]): string => {
  if (account.role === "admin") return t("users.administrator");
  const role = roles.find((entry) => entry.id === account.roleId);
  return role ? roleName(role) : "";
};

/** Two roles exist only so that no account lost or gained anything when roles came. They are
 *  offered where somebody still holds them. */
const LEGACY = new Set(["watch-only", "library-downloads"]);
export const offeredRoles = (roles: readonly AccountRole[], held?: string): AccountRole[] =>
  roles.filter((role) => !LEGACY.has(role.id) || role.id === held);

/** The role in one library decides about that library alone, never about downloads, so the
 *  built-in roles that differ only in downloads are not offered twice. */
export const offeredLibraryRoles = (roles: readonly AccountRole[], held?: string): AccountRole[] =>
  offeredRoles(roles, held).filter((role) => role.id !== "downloader" || role.id === held);

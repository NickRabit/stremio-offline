import { addonAllowed } from "../addons.js";
import { libraryVisible, type LibraryRecord } from "../libraries.js";
import type { AddonRecord } from "../types.js";
import {
  ADMIN_KINDS,
  type NotificationKind,
  type NotificationPrefs,
  type NotificationRecipient,
} from "./types.js";

const DOWNLOAD_COMPLETED = `download.completed`;
const DOWNLOAD_FAILED = `download.failed`;

export interface AccessDeps {
  users: () => readonly NotificationRecipient[];
  prefsFor: (userId: string) => NotificationPrefs;
  addons: () => ReadonlyArray<AddonRecord>;
  libraries: () => ReadonlyArray<LibraryRecord>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function eventAllowed(
  owner: string,
  kind: NotificationKind,
  subject: Record<string, unknown>,
  deps: AccessDeps,
): boolean {
  const user = deps.users().find((candidate) => candidate.id === owner);
  if (!user || user.child || user.disabled) return false;
  if (ADMIN_KINDS.has(kind) && user.role !== "admin") return false;
  if (!deps.prefsFor(owner).events[kind]) return false;

  const follow = isObject(subject.follow) ? subject.follow : undefined;
  const checksAddon = kind === "episode.released"
    || kind === "follow.attention"
    || (kind === "episode.downloaded" && follow !== undefined);
  if (checksAddon) {
    const key = kind === "episode.downloaded" ? follow?.addonKey : subject.addonKey;
    if (typeof key === "string" && key.length > 0) {
      const addon = deps.addons().find((candidate) => candidate.key === key);
      if (!addon
        || !addon.enabled
        || !addonAllowed(addon, { id: user.id, role: user.role })) return false;
    }
  }

  if (kind === DOWNLOAD_COMPLETED || kind === DOWNLOAD_FAILED || kind === "episode.downloaded") {
    const libraryId = subject.libraryId;
    if (typeof libraryId === "string") {
      const library = deps.libraries().find((candidate) => candidate.id === libraryId);
      if (!library || !libraryVisible(library, { id: user.id, role: user.role })) return false;
    }
  }
  return true;
}

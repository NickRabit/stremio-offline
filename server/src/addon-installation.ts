import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { REMOTE_LIBRARY_ID } from "./media-server-types.js";
import { contentReadable, type AccessSource, type ContentReadNeed } from "./revocation.js";
import { findUserById, twoFactorSetupRequired, type UserRecord } from "./users.js";

const TOKEN_PATTERN = /^(usr_[a-f0-9]{8})\.[A-Za-z0-9_-]{43}$/;

const digest = (secret: string, token: string): Buffer =>
  createHmac("sha256", secret).update(token).digest();

/** Replaces the account's live installation and returns the clear bearer once. */
export function issueAddonInstallation(user: UserRecord): string {
  const token = `${user.id}.${randomBytes(32).toString("base64url")}`;
  user.addonInstallationDigest = digest(user.secret, token).toString("hex");
  return token;
}

export function revokeAddonInstallation(user: UserRecord): void {
  delete user.addonInstallationDigest;
}

/** Resolves an installation against current live account state, never as a browser session. */
export function resolveAddonInstallation(users: UserRecord[], bearer: string): UserRecord | undefined {
  if (typeof bearer !== "string" || bearer.length !== 56) return undefined;
  const match = TOKEN_PATTERN.exec(bearer);
  if (!match) return undefined;
  const user = findUserById(users, match[1]!);
  if (!user || user.disabled || user.mustChangePassword) return undefined;
  const stored = user.addonInstallationDigest;
  if (typeof stored !== "string" || !/^[a-f0-9]{64}$/.test(stored)) return undefined;
  return timingSafeEqual(Buffer.from(stored, "hex"), digest(user.secret, bearer)) ? user : undefined;
}

/** Eligibility for an addon installation to read an addon or a local library. */
export function readAddonInstallation(
  source: AccessSource & { settings(): { requireAdminTwoFactor?: boolean } },
  bearer: string,
  need: ContentReadNeed = {},
): UserRecord | undefined {
  const user = resolveAddonInstallation(source.users(), bearer);
  if (!user || twoFactorSetupRequired(user, source.settings())) return undefined;
  if (need.libraryId !== undefined && REMOTE_LIBRARY_ID.test(need.libraryId)) return undefined;
  return contentReadable(user, source, need) ? user : undefined;
}

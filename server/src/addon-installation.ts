import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { REMOTE_LIBRARY_ID } from "./media-server-types.js";
import { contentReadable, type AccessSource, type ContentReadNeed } from "./revocation.js";
import { secretTag } from "./totp.js";
import { findUserById, twoFactorSetupRequired, type UserRecord } from "./users.js";

const TOKEN_PATTERN = /^(usr_[a-f0-9]{8})\.[A-Za-z0-9_-]{43}$/;
const INSTALLATION_GENERATION = "stremio-offline/addon-installation/v1\0";

const digest = (secret: string, token: string): Buffer =>
  createHmac("sha256", secret).update(token).digest();

/** Replaces the account's live installation and returns the clear bearer once. */
export function issueAddonInstallation(user: UserRecord): string {
  const token = `${user.id}.${randomBytes(32).toString("base64url")}`;
  user.addonInstallationDigest = digest(user.secret, token).toString("hex");
  user.addonInstallationSecretTag = secretTag(user.secret);
  return token;
}

export function revokeAddonInstallation(user: UserRecord): void {
  delete user.addonInstallationDigest;
  delete user.addonInstallationSecretTag;
}

export function addonInstallationActive(user: UserRecord): boolean {
  if (!user.addonInstallationDigest) return false;
  return user.addonInstallationSecretTag === undefined
    || user.addonInstallationSecretTag === secretTag(user.secret);
}

/** An external installation session, derived from both the account secret and the digest. */
export function addonInstallationSid(user: UserRecord): string | undefined {
  const stored = user.addonInstallationDigest;
  if (typeof stored !== "string" || !/^[a-f0-9]{64}$/.test(stored)) return undefined;
  const generation = createHmac("sha256", user.secret)
    .update(INSTALLATION_GENERATION)
    .update(user.id)
    .update("\0")
    .update(stored)
    .digest("base64url");
  return `addon-${generation}`;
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

type AddonAccessSource = AccessSource & { settings(): { requireAdminTwoFactor?: boolean } };

/** Eligibility for an already-resolved account, without a browser session or clear bearer. */
export function readAddonInstallationAccount(
  source: AddonAccessSource,
  user: UserRecord | undefined,
  need: ContentReadNeed = {},
): UserRecord | undefined {
  if (!user || user.disabled || user.mustChangePassword || !addonInstallationSid(user)) return undefined;
  if (twoFactorSetupRequired(user, source.settings())) return undefined;
  if (need.libraryId !== undefined && REMOTE_LIBRARY_ID.test(need.libraryId)) return undefined;
  return contentReadable(user, source, need) ? user : undefined;
}

/** Eligibility for an addon installation to read an addon or a local library. */
export function readAddonInstallation(
  source: AddonAccessSource,
  bearer: string,
  need: ContentReadNeed = {},
): UserRecord | undefined {
  const user = resolveAddonInstallation(source.users(), bearer);
  return readAddonInstallationAccount(source, user, need);
}

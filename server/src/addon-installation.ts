import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { REMOTE_LIBRARY_ID } from "./media-server-types.js";
import { contentReadable, type AccessSource, type ContentReadNeed } from "./revocation.js";
import { secretTag } from "./totp.js";
import { findUserById, twoFactorSetupRequired, type UserRecord } from "./users.js";

const TOKEN_PATTERN = /^(usr_[a-f0-9]{8})\.[A-Za-z0-9_-]{43}$/;
const INSTALLATION_GENERATION = "stremio-offline/addon-installation/v1\0";

const digest = (secret: string, token: string): Buffer =>
  createHmac("sha256", secret).update(token).digest();

const SEAL_VERSION = "v1";
const SEAL_PURPOSE = "stremio-offline/addon-installation/seal/v1\0";
const SEAL_PATTERN = /^v1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{75})$/;

/** The key is derived from the account secret, so rotating the secret (a password change,
 *  signing out everywhere) leaves the sealed copy unreadable, as it leaves the link dead. */
const sealKey = (user: UserRecord): Buffer =>
  createHmac("sha256", user.secret).update(SEAL_PURPOSE).update(user.id).digest();

/** Bound to the account and to the digest it was sealed beside, so a copy left over from an
 *  earlier link never opens next to a newer one. */
const sealAad = (user: UserRecord, digestHex: string): Buffer =>
  Buffer.from(`${SEAL_PURPOSE}${user.id}\0${digestHex}`, "utf8");

function sealToken(user: UserRecord, token: string, digestHex: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealKey(user), iv);
  cipher.setAAD(sealAad(user, digestHex));
  const body = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [SEAL_VERSION, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

function openToken(user: UserRecord, sealed: string, digestHex: string): string | undefined {
  const match = SEAL_PATTERN.exec(sealed);
  if (!match) return undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", sealKey(user), Buffer.from(match[1]!, "base64url"));
    decipher.setAAD(sealAad(user, digestHex));
    decipher.setAuthTag(Buffer.from(match[2]!, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(match[3]!, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

/** Replaces the account's live installation and returns the clear bearer. A sealed copy is
 *  kept so the account can show the same link again without rotating it. */
export function issueAddonInstallation(user: UserRecord): string {
  const token = `${user.id}.${randomBytes(32).toString("base64url")}`;
  const digestHex = digest(user.secret, token).toString("hex");
  user.addonInstallationDigest = digestHex;
  user.addonInstallationSecretTag = secretTag(user.secret);
  user.addonInstallationSealed = sealToken(user, token, digestHex);
  return token;
}

/** Stored in place of a sealed copy that must never be shown: the link keeps working on the
 *  devices that have it, but neither showing it nor the first-load sealing can bring it back. */
const WITHHELD_SEAL = "withheld";

/** An adult account that becomes a child keeps its link, but an administrator, who may now
 *  show a child's link, must not learn the one the adult installed. Rotating replaces it. */
export function withholdAddonInstallation(user: UserRecord): void {
  if (user.addonInstallationDigest) user.addonInstallationSealed = WITHHELD_SEAL;
}

export function revokeAddonInstallation(user: UserRecord): void {
  delete user.addonInstallationDigest;
  delete user.addonInstallationSecretTag;
  delete user.addonInstallationSealed;
}

/** The live link of the account, or undefined when there is none or it cannot be shown:
 *  a link issued before links were sealed, or a sealed copy that no longer matches. */
export function revealAddonInstallation(user: UserRecord): string | undefined {
  if (!addonInstallationActive(user)) return undefined;
  const stored = user.addonInstallationDigest;
  const sealed = user.addonInstallationSealed;
  if (typeof stored !== "string" || !/^[a-f0-9]{64}$/.test(stored) || typeof sealed !== "string") return undefined;
  const token = openToken(user, sealed, stored);
  if (!token || !TOKEN_PATTERN.test(token) || !token.startsWith(`${user.id}.`)) return undefined;
  return timingSafeEqual(Buffer.from(stored, "hex"), digest(user.secret, token)) ? token : undefined;
}

/** A link issued before links were sealed is sealed the first time the TV presents it, so
 *  it can be shown again without rotating it. True when the record changed. */
export function rememberAddonInstallation(user: UserRecord, bearer: string): boolean {
  if (typeof user.addonInstallationSealed === "string" || !addonInstallationActive(user)) return false;
  if (resolveAddonInstallation([user], bearer) !== user) return false;
  user.addonInstallationSealed = sealToken(user, bearer, user.addonInstallationDigest!);
  return true;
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

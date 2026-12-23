import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCallback } from "node:crypto";
import { promisify } from "node:util";
import { AppError } from "./errors.js";

const scrypt = promisify(scryptCallback) as (
  password: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

export const ENCRYPTED_FORMAT = "stremio-offline-settings-encrypted";
export const BACKUP_PASSWORD_MIN = 8;
export const BACKUP_PASSWORD_MAX = 1024;
const VERSION = 1;
/** Fixed per version, never read from the file: a crafted one must not choose the memory. */
const COST = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const AAD = Buffer.from(`${ENCRYPTED_FORMAT}:${VERSION}`, "utf8");

export interface EncryptedSettingsBackup {
  format: typeof ENCRYPTED_FORMAT;
  version: typeof VERSION;
  salt: string;
  iv: string;
  tag: string;
  data: string;
}

const keyOf = (password: string, salt: Buffer) => scrypt(password.normalize("NFKC"), salt, 32, COST);
const damaged = () => new AppError("The backup file has an invalid format.", "err.backupFormat");

export const isEncryptedBackup = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && (value as { format?: unknown }).format === ENCRYPTED_FORMAT;

export function requireBackupPassword(value: unknown): string {
  if (typeof value !== "string" || value.length < BACKUP_PASSWORD_MIN || value.length > BACKUP_PASSWORD_MAX) {
    throw new AppError(`The password must have at least ${BACKUP_PASSWORD_MIN} characters.`, "err.backupPasswordShort", 400, { count: BACKUP_PASSWORD_MIN });
  }
  return value;
}

export async function encryptSettingsBackup(backup: unknown, password: string): Promise<EncryptedSettingsBackup> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", await keyOf(password, salt), iv);
  cipher.setAAD(AAD);
  const data = Buffer.concat([cipher.update(JSON.stringify(backup), "utf8"), cipher.final()]);
  return {
    format: ENCRYPTED_FORMAT,
    version: VERSION,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
}

export async function decryptSettingsBackup(file: Record<string, unknown>, password: unknown): Promise<unknown> {
  if (Number(file.version) > VERSION) throw new AppError("This backup was made by a newer version of the application.", "err.backupNewer");
  const part = (name: string) => {
    const value = file[name];
    if (typeof value !== "string") throw damaged();
    return Buffer.from(value, "base64");
  };
  const [salt, iv, tag, data] = [part("salt"), part("iv"), part("tag"), part("data")];
  if (file.version !== VERSION || salt.length !== 16 || iv.length !== 12 || tag.length !== 16) throw damaged();
  if (typeof password !== "string" || !password || password.length > BACKUP_PASSWORD_MAX) {
    throw new AppError("This backup is protected by a password.", "err.backupPasswordNeeded");
  }
  const decipher = createDecipheriv("aes-256-gcm", await keyOf(password, salt), iv, { authTagLength: 16 });
  decipher.setAAD(AAD);
  decipher.setAuthTag(tag);
  let text: string;
  try {
    text = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    // The cipher cannot tell a wrong password from a changed file, so neither can the answer.
    throw new AppError("The password is wrong, or the file is damaged.", "err.backupPasswordWrong");
  }
  try { return JSON.parse(text); } catch { throw damaged(); }
}

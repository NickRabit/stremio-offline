import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Store } from "./store.js";
import { findUser } from "./users.js";
import type { UtilityParentPort } from "./server-start.js";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const compact = (key: string): string =>
  key.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");

export const isDesktopRecoveryKey = (key: string): boolean => {
  const value = compact(key);
  return value.length === 32 && [...value].every((character) => ALPHABET.includes(character));
};

export function newDesktopRecoveryKey(): string {
  const value = Array.from(randomBytes(32), (byte) => ALPHABET[byte & 31]).join("");
  return value.match(/.{4}/g)!.join("-");
}

export const desktopRecoveryDigest = (key: string): string =>
  createHash("sha256").update(compact(key)).digest("hex");

export function desktopRecoveryKeyMatches(digest: string | undefined, key: string): boolean {
  if (!digest) return false;
  const wanted = Buffer.from(desktopRecoveryDigest(key));
  const stored = Buffer.from(digest);
  return stored.length === wanted.length && timingSafeEqual(stored, wanted);
}

export type DesktopRecoveryCheckOutcome = "match" | "unknown-account" | "recovery-failed";

interface RecoveryCheckMessage {
  type: "desktop-recovery-key-check";
  requestId: string;
  username: string;
  key: string;
}

const recoveryCheckMessage = (event: unknown): RecoveryCheckMessage | undefined => {
  const candidate = event !== null && typeof event === "object" && "data" in event
    ? (event as { data?: unknown }).data
    : event;
  if (candidate === null || typeof candidate !== "object") return undefined;
  const record = candidate as Record<string, unknown>;
  if (record.type !== "desktop-recovery-key-check"
    || typeof record.requestId !== "string" || !/^[0-9a-f-]{36}$/i.test(record.requestId)
    || typeof record.username !== "string" || record.username.length === 0 || record.username.length > 200
    || typeof record.key !== "string" || record.key.length === 0 || record.key.length > 256) return undefined;
  return record as unknown as RecoveryCheckMessage;
};

/** A check that avoids restarting the desktop backend for a key that is already known to be
 *  wrong. The reset path still compares and consumes the digest inside its own store write. */
export function listenForDesktopRecoveryChecks(
  parentPort: UtilityParentPort | null,
  store: Pick<Store, "users">,
  env: NodeJS.ProcessEnv,
): void {
  if (env.DESKTOP_LOCAL_BACKEND !== "1" || !parentPort?.on) return;
  parentPort.on("message", (event) => {
    const message = recoveryCheckMessage(event);
    if (!message) return;
    const user = findUser(store.users(), message.username);
    const outcome: DesktopRecoveryCheckOutcome = !user
      ? "unknown-account"
      : !user.child && !user.disabled && desktopRecoveryKeyMatches(user.desktopRecoveryKey?.digest, message.key)
        ? "match"
        : "recovery-failed";
    parentPort.postMessage({
      type: "desktop-recovery-key-check-result",
      requestId: message.requestId,
      outcome,
    });
  });
}

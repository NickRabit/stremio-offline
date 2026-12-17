import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const RECOVERY_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_CHALLENGE_FAILURES = 5;
const MAX_CHALLENGES = 5000;

export function base32Encode(bytes: Buffer): string {
  let output = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32[(value >>> bits) & 31];
    }
  }
  if (bits > 0) output += BASE32[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(text: string): Buffer {
  const compact = text.replace(/\s/g, "").toUpperCase();
  if (!/^[A-Z2-7]*={0,6}$/.test(compact)) throw new Error("Invalid Base32 text.");
  const encoded = compact.replace(/=+$/, "");
  const output: number[] = [];
  let bits = 0;
  let value = 0;
  for (const character of encoded) {
    value = (value << 5) | BASE32.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output.push((value >>> bits) & 255);
    }
  }
  return Buffer.from(output);
}

/** 20 random bytes as RFC 4648 Base32, upper case, no padding (32 chars). */
export const newTotpSecret = (): string => base32Encode(randomBytes(20));

/** The 6-digit code for one counter (RFC 4226 dynamic truncation over HMAC-SHA1). */
export function totpAt(secret: string, counter: number): string {
  if (!Number.isSafeInteger(counter) || counter < 0) throw new Error("The TOTP counter is invalid.");
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = digest[digest.length - 1]! & 15;
  const binary = ((digest[offset]! & 127) << 24)
    | (digest[offset + 1]! << 16)
    | (digest[offset + 2]! << 8)
    | digest[offset + 3]!;
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

export const totpCounter = (nowMs: number) => Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);

const safeEqual = (left: string, right: string): boolean => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};

export function verifyTotp(secret: string, code: string, lastStep: number, nowMs = Date.now()): number | undefined {
  const compact = code.trim().replace(/\s/g, "");
  if (!/^[0-9]{6}$/.test(compact)) return undefined;
  const current = totpCounter(nowMs);
  let matched: number | undefined;
  for (const step of [current - 1, current, current + 1]) {
    if (step <= lastStep) continue;
    if (safeEqual(totpAt(secret, step), compact) && matched === undefined) matched = step;
  }
  return matched;
}

export function otpauthUri(secret: string, username: string): string {
  return `otpauth://totp/Stremio%20Offline:${encodeURIComponent(username)}?secret=${secret}&issuer=Stremio%20Offline`;
}

/** Ten codes, each "XXXXX-XXXXX" from the Crockford alphabet 0123456789ABCDEFGHJKMNPQRSTVWXYZ. */
export function newRecoveryCodes(): string[] {
  return Array.from({ length: 10 }, () => {
    const raw = randomBytes(10);
    const code = Array.from(raw, (byte) => RECOVERY_ALPHABET[byte & 31]).join("");
    return `${code.slice(0, 5)}-${code.slice(5)}`;
  });
}

/** Upper case, strip spaces and dashes, O->0, I and L->1. */
export const normalizeRecoveryCode = (code: string): string =>
  code.toUpperCase().replace(/[\s-]/g, "").replace(/[OI]/g, (character) => character === "O" ? "0" : "1")
    .replace(/L/g, "1");

/** SHA-256 hex of the normalised code. */
export const hashRecoveryCode = (code: string): string =>
  createHash("sha256").update(normalizeRecoveryCode(code)).digest("hex");

/** Index of the matching hash in `hashes` or -1; compares every entry in constant time. */
export function matchRecoveryCode(hashes: readonly string[], code: string): number {
  const wanted = Buffer.from(hashRecoveryCode(code));
  let matched = -1;
  for (let index = 0; index < hashes.length; index += 1) {
    const candidate = Buffer.from(hashes[index]!);
    const equal = candidate.length === wanted.length && timingSafeEqual(candidate, wanted);
    if (equal && matched === -1) matched = index;
  }
  return matched;
}

export interface ChallengeClaims {
  userId: string;
  remember: boolean;
  secretTag: string;
  expiresAt: number;
  id: string;
  deviceKey?: string;
  deviceCredential?: string | null;
}

/** The tag binds a challenge to the account's current session secret:
 *  sha256(secret).slice(0, 16) hex. */
export const secretTag = (secret: string): string =>
  createHash("sha256").update(secret).digest("hex").slice(0, 16);

interface ChallengeState {
  claims: ChallengeClaims;
  failures: number;
}

export class SignInChallenges {
  private readonly key = randomBytes(32);
  private readonly states = new Map<string, ChallengeState>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = CHALLENGE_TTL_MS,
    private readonly maxFailures = MAX_CHALLENGE_FAILURES,
  ) {}

  private prune(): void {
    const now = this.now();
    for (const [id, state] of this.states) {
      if (state.claims.expiresAt <= now) this.states.delete(id);
    }
  }

  issue(
    userId: string,
    remember: boolean,
    accountSecret: string,
    deviceKey?: string,
    deviceCredential?: string | null,
  ): string {
    this.prune();
    while (this.states.size >= MAX_CHALLENGES) {
      this.states.delete(this.states.keys().next().value!);
    }
    const claims: ChallengeClaims = {
      userId,
      remember,
      secretTag: secretTag(accountSecret),
      expiresAt: this.now() + this.ttlMs,
      id: randomBytes(16).toString("base64url"),
      ...(deviceKey ? { deviceKey } : {}),
      ...(deviceCredential !== undefined ? { deviceCredential } : {}),
    };
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const signature = createHmac("sha256", this.key).update(payload).digest("base64url");
    this.states.set(claims.id, { claims, failures: 0 });
    return `${payload}.${signature}`;
  }

  /** A signed but inactive challenge returns null. Malformed or unsigned input returns undefined. */
  read(token: string): ChallengeClaims | null | undefined {
    this.prune();
    const parts = token.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
    const expected = createHmac("sha256", this.key).update(parts[0]).digest("base64url");
    if (!safeEqual(parts[1], expected)) return undefined;
    try {
      const claims = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Partial<ChallengeClaims>;
      if (typeof claims.userId !== "string" || !claims.userId
        || typeof claims.remember !== "boolean"
        || typeof claims.secretTag !== "string"
        || typeof claims.expiresAt !== "number"
        || typeof claims.id !== "string"
        || (claims.deviceKey !== undefined && (typeof claims.deviceKey !== "string" || !claims.deviceKey))
        || (claims.deviceCredential !== undefined
          && claims.deviceCredential !== null
          && (typeof claims.deviceCredential !== "string" || !claims.deviceCredential))) return undefined;
      const state = this.states.get(claims.id);
      if (!state || state.failures >= this.maxFailures || state.claims.expiresAt <= this.now()) return null;
      return state.claims;
    } catch {
      return undefined;
    }
  }

  /** An inactive challenge has no attempt to spend. Otherwise returns whether this failure exhausted it. */
  fail(id: string): boolean | undefined {
    this.prune();
    const state = this.states.get(id);
    if (!state) return undefined;
    state.failures += 1;
    if (state.failures < this.maxFailures) return false;
    this.states.delete(id);
    return true;
  }

  consume(id: string): void {
    this.prune();
    this.states.delete(id);
  }

  /** Consumes a live challenge and says whether it was still there, so two requests carrying
   *  the same challenge cannot both sign in. Synchronous, for use inside a state mutator. */
  take(id: string): boolean {
    this.prune();
    const state = this.states.get(id);
    if (!state || state.failures >= this.maxFailures) return false;
    this.states.delete(id);
    return true;
  }
}

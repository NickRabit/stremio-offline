import { randomBytes, timingSafeEqual } from "node:crypto";
import { AppError } from "./errors.js";
import { base32Decode, matchRecoveryCode, totpAt, totpCounter } from "./totp.js";
import type { TwoFactorApp, TwoFactorRecord, UserRecord } from "./users.js";

export const MAX_TWO_FACTOR_APPS = 5;
export const MIGRATED_APP_ID = "tfa_00000000";
export const APP_NAME_MAX = 40;

export type SecondFactorBody = { code?: unknown; recoveryCode?: unknown };
export type FactorMatch =
  | { kind: "app"; appId: string; step: number }
  | { kind: "recovery"; index: number };

export interface TwoFactorAppView {
  id: string;
  name: string;
  addedAt: string;
  lastUsedAt?: string;
}

export interface TwoFactorStatusView {
  enabled: boolean;
  required: boolean;
  enabledAt?: string;
  recoveryCodesLeft?: number;
  apps: TwoFactorAppView[];
}

const badCode = (status: 400 | 401) => new AppError("The code is wrong.", "err.badCode", status);

const safeEqual = (left: string, right: string): boolean => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};

interface AppMatch {
  app: TwoFactorApp;
  step: number;
}

const matchingApps = (record: TwoFactorRecord, code: unknown, nowMs: number): AppMatch[] => {
  if (typeof code !== "string") return [];
  const compact = code.replace(/\s/g, "");
  if (!/^[0-9]{6}$/.test(compact)) return [];
  const counter = totpCounter(nowMs);
  const matches: AppMatch[] = [];
  for (const app of record.apps) {
    for (const step of [counter - 1, counter, counter + 1]) {
      if (safeEqual(totpAt(app.secret, step), compact)) matches.push({ app, step });
    }
  }
  return matches;
};

export function matchFactor(
  record: TwoFactorRecord,
  body: SecondFactorBody,
  nowMs = Date.now(),
): FactorMatch | undefined {
  const appMatches = matchingApps(record, body.code, nowMs);
  if (appMatches.length === 1) {
    const match = appMatches[0]!;
    if (match.step > match.app.lastStep) return { kind: "app", appId: match.app.id, step: match.step };
  }
  if (typeof body.recoveryCode === "string") {
    const index = matchRecoveryCode(record.recovery, body.recoveryCode);
    if (index !== -1) return { kind: "recovery", index };
  }
  return undefined;
}

export function spendFactor(
  live: TwoFactorRecord,
  match: FactorMatch,
  body: SecondFactorBody,
  nowMs = Date.now(),
  badCodeStatus: 400 | 401 = 400,
): TwoFactorRecord {
  if (match.kind === "app") {
    const matches = matchingApps(live, body.code, nowMs);
    if (matches.length !== 1) throw badCode(badCodeStatus);
    const current = matches[0]!;
    if (current.app.id !== match.appId || current.step !== match.step || current.step <= current.app.lastStep) {
      throw badCode(badCodeStatus);
    }
    return {
      ...live,
      apps: live.apps.map((candidate) => candidate.id === current.app.id
        ? { ...candidate, lastStep: current.step, lastUsedAt: new Date(nowMs).toISOString() }
        : candidate),
    };
  }

  if (typeof body.recoveryCode !== "string") throw badCode(badCodeStatus);
  const index = matchRecoveryCode(live.recovery, body.recoveryCode);
  if (index === -1) throw badCode(badCodeStatus);
  return { ...live, recovery: live.recovery.filter((_hash, current) => current !== index) };
}

const isSecret = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  try {
    return base32Decode(value).length > 0;
  } catch {
    return false;
  }
};

const isApp = (value: unknown): value is TwoFactorApp => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const app = value as Record<string, unknown>;
  return typeof app.id === "string"
    && typeof app.name === "string"
    && isSecret(app.secret)
    && typeof app.addedAt === "string"
    && Number.isSafeInteger(app.lastStep)
    && (app.lastUsedAt === undefined || typeof app.lastUsedAt === "string");
};

const recoveryHashes = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((hash): hash is string => typeof hash === "string") : [];

/**
 * Reads a stored factor without ever turning two-factor sign-in off by accident.
 * A damaged entry is dropped on its own, so the healthy apps and recovery codes
 * keep working; whatever is left, even nothing, keeps the account asking for a
 * code, because dropping the record would let the password alone in. Only an
 * absent record means off.
 */
export function normalizeTwoFactor(value: unknown): TwoFactorRecord | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) return { enabledAt: "", apps: [], recovery: [] };
  const record = value as Record<string, unknown>;
  const enabledAt = typeof record.enabledAt === "string" ? record.enabledAt : "";
  const recovery = recoveryHashes(record.recovery);
  if (Array.isArray(record.apps)) {
    const apps = record.apps.filter(isApp);
    const occupied = new Set(apps.map((app) => app.id));
    const uniqueIds = occupied.size === apps.length;
    if (!uniqueIds) {
      // Reserve all original IDs first, including those later in the list.
      const seen = new Set<string>();
      let next = 1;
      for (const [index, app] of apps.entries()) {
        if (seen.has(app.id)) {
          let id: string;
          do {
            id = `tfa_${next.toString(16).padStart(8, "0")}`;
            next += 1;
          } while (occupied.has(id));
          occupied.add(id);
          apps[index] = { ...app, id };
        }
        seen.add(app.id);
      }
    }
    const intact = uniqueIds && enabledAt === record.enabledAt
      && apps.length === record.apps.length
      && Array.isArray(record.recovery) && recovery.length === record.recovery.length;
    return intact ? value as TwoFactorRecord : { enabledAt, apps, recovery };
  }
  // The single-app shape from before several apps; its secret becomes the reserved app.
  const legacy = isSecret(record.secret) && Number.isSafeInteger(record.lastStep)
    ? [{ id: MIGRATED_APP_ID, name: "", secret: record.secret, addedAt: enabledAt, lastStep: record.lastStep as number }]
    : [];
  return { enabledAt, apps: legacy, recovery };
}

export function newAppId(apps: readonly TwoFactorApp[]): string {
  const used = new Set(apps.map((app) => app.id));
  used.add(MIGRATED_APP_ID);
  let id = `tfa_${randomBytes(4).toString("hex")}`;
  while (used.has(id)) id = `tfa_${randomBytes(4).toString("hex")}`;
  return id;
}

export function parseAppName(value: unknown, options: { optional: boolean }): string {
  if (value === undefined && options.optional) return "";
  if (typeof value !== "string") {
    throw new AppError("The request was not understood.", "err.invalidRequest", 400);
  }
  const name = value.trim();
  if ((!options.optional && !name)
    || name.length > APP_NAME_MAX
    || /[\u0000-\u001f\u007f-\u009f]/.test(name)) {
    throw new AppError("The request was not understood.", "err.invalidRequest", 400);
  }
  return name;
}

export function twoFactorStatus(user: UserRecord, required: boolean): TwoFactorStatusView {
  if (!user.twoFactor) return { enabled: false, required, apps: [] };
  return {
    enabled: true,
    required,
    enabledAt: user.twoFactor.enabledAt,
    recoveryCodesLeft: user.twoFactor.recovery.length,
    apps: user.twoFactor.apps.map((app) => ({
      id: app.id,
      name: app.name,
      addedAt: app.addedAt,
      ...(app.lastUsedAt ? { lastUsedAt: app.lastUsedAt } : {}),
    })),
  };
}

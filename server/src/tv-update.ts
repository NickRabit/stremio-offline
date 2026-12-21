const checks = ["unknown", "checking", "ok", "unavailable", "invalid"] as const;
const phases = ["off", "idle", "downloading", "ready", "installing", "confirmation", "failed"] as const;
const failures = ["unpublished", "network", "storage", "verification", "install"] as const;
const permissions = ["unknown", "allowed", "blocked"] as const;
export const TV_UPDATE_REQUEST_MIN_VERSION = "0.7.288";

export interface TvUpdate {
  model: string;
  sdk: number;
  installed: string;
  target: string | null;
  installPermission: typeof permissions[number];
  check: typeof checks[number];
  phase: typeof phases[number];
  failure: typeof failures[number] | null;
  checkedAt: number | null;
  attemptedAt: number | null;
  reportedAt: number;
  requestId?: string;
}

const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === "string" && values.some((entry) => entry === value);
const date = (value: unknown): value is number | null => value === null ||
  (typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000);
const version = (value: unknown): value is string =>
  typeof value === "string" && /^\d{1,5}\.\d{1,5}\.\d{1,6}$/.test(value);
export function supportsTvUpdateRequest(installed: string): boolean {
  if (!version(installed)) return false;
  const current = installed.split(".").map(Number);
  const minimum = TV_UPDATE_REQUEST_MIN_VERSION.split(".").map(Number);
  const different = current.findIndex((part, index) => part !== minimum[index]);
  return different === -1 || current[different]! > minimum[different]!;
}
const requestId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{24}$/.test(value);

export function readTvUpdate(value: unknown, reportedAt: number): TvUpdate | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || !date(reportedAt)) return;
  const { model: rawModel, sdk, installed, target, installPermission, check, phase, failure, checkedAt, attemptedAt, requestId: commandId } =
    value as Record<string, unknown>;
  if (typeof rawModel !== "string" || !rawModel.trim() || rawModel.length > 80
    || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(rawModel)
    || typeof sdk !== "number" || !Number.isInteger(sdk) || sdk < 1 || sdk > 999
    || !version(installed) || !(target === null || version(target))
    || !oneOf(permissions, installPermission) || !oneOf(checks, check) || !oneOf(phases, phase)
    || !(failure === null || oneOf(failures, failure)) || (phase === "failed") !== (failure !== null)
    || !date(checkedAt) || !date(attemptedAt) || !(commandId === undefined || requestId(commandId))) return;
  return {
    model: rawModel.trim(), sdk, installed, target, installPermission, check, phase, failure, checkedAt, attemptedAt, reportedAt,
    ...(commandId === undefined ? {} : { requestId: commandId }),
  };
}

export function storedTvUpdate(json: string | null): TvUpdate | undefined {
  if (!json) return;
  try {
    const value = JSON.parse(json);
    if (typeof value?.reportedAt === "number") return readTvUpdate(value, value.reportedAt);
  } catch { /* A bad optional report must not prevent device recovery. */ }
}

import type { TvUpdateReport } from "./types";

export const TV_UPDATE_REQUEST_MIN_VERSION = "0.7.288";
export const TV_REPORT_STALE_MS = 24 * 60 * 60_000;
export const AUTO_INSTALL_MIN_SDK = 31;

const parts = (value: string): [number, number, number] | null => {
  const match = /^(\d{1,5})\.(\d{1,5})\.(\d{1,6})$/.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
};

const compareParts = (left: readonly number[], right: readonly number[]) => {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  }
  return 0;
};

export function supportsTvUpdateRequest(installed: string): boolean {
  const current = parts(installed);
  const minimum = parts(TV_UPDATE_REQUEST_MIN_VERSION)!;
  return current !== null && compareParts(current, minimum) >= 0;
}

export function tvReportFreshness(
  report: Pick<TvUpdateReport, "check" | "installed" | "target" | "reportedAt">,
  serverVersion: string | undefined,
  now: number,
) {
  const age = now - report.reportedAt > TV_REPORT_STALE_MS;
  const current = serverVersion ? parts(serverVersion) : null;
  const installed = parts(report.installed);
  const version = report.check === "ok" && current !== null
    && (report.target !== null ? report.target !== serverVersion : installed !== null && compareParts(current, installed) > 0);
  return { age, version, stale: age || version };
}

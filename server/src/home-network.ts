import type { Request } from "express";
import {
  formatAddressRange,
  isPrivateAddress,
  parseAddressRange,
  parseUsableAddressRange,
  rangeContains,
} from "./address-range.js";
import { canonicalAddress, clientAddress } from "./client-address.js";
import { AppError } from "./errors.js";

export type HomeVerdict = "home" | "away" | "unknown";

const invalid = (entry: unknown): never => {
  const value = String(entry);
  throw new AppError(`Not a usable address range: ${value}`, "err.homeNetworkInvalid", 400, { entry: value });
};

export function parseHomeNetworks(input: unknown): string[] {
  if (!Array.isArray(input)) return invalid(input);
  const entries: string[] = [];
  for (const value of input) {
    if (typeof value !== "string") return invalid(value);
    const entry = value.trim();
    if (entry) entries.push(entry);
  }
  if (entries.length > 64) return invalid("more than 64 entries");

  const ranges: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const parsed = parseUsableAddressRange(entry);
    if ("refusal" in parsed) return invalid(entry);
    const normalized = formatAddressRange(parsed.range);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    ranges.push(normalized);
  }
  return ranges;
}

export function homeVerdict(address: string | undefined, ranges: readonly string[]): HomeVerdict {
  const canonical = address === undefined ? undefined : canonicalAddress(address);
  if (!canonical) return "unknown";
  if (isPrivateAddress(canonical)) return "home";
  for (const text of ranges) {
    const range = parseAddressRange(text);
    if (range && rangeContains(range, canonical)) return "home";
  }
  return "away";
}

export const isAway = (address: string | undefined, ranges: readonly string[]): boolean =>
  homeVerdict(address, ranges) !== "home";

/** Whether this request comes from outside the home networks, exactly as
 *  POST /api/playback decides it: the resolved client address against
 *  `store.settings().homeNetworks`; an unresolved address counts as away. */
export function requestIsAway(
  req: Request,
  store: { settings(): { homeNetworks?: string[] } },
): boolean {
  const address = clientAddress(req);
  return isAway(
    address.resolved ? address.address : undefined,
    store.settings().homeNetworks ?? [],
  );
}

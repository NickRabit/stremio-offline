import type { SourceProfile } from "./types";
import { resolveStreamSort, type StreamOrder } from "./streams";

const STORAGE_KEY = "device-stream-sort";
const AWAY_STORAGE_KEY = "device-stream-sort-away";
const FIXED_ORDERS = new Set(["size-desc", "size-asc", "addon"]);

function validDeviceStreamSort(value: string | null): string | null {
  if (value && FIXED_ORDERS.has(value)) return value;
  if (value?.startsWith("rule:") && value.slice("rule:".length)) return value;
  return null;
}

/** The stored device value, or null when nothing (or something malformed) is stored. */
export function deviceStreamSort(): string | null {
  try {
    return validDeviceStreamSort(localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

/** Null removes the key. Storage errors are swallowed (private mode). */
export function rememberDeviceStreamSort(value: string | null): void {
  const valid = validDeviceStreamSort(value);
  try {
    if (valid) localStorage.setItem(STORAGE_KEY, valid);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage may be unavailable; playback still follows the account setting.
  }
}

export function deviceStreamSortAway(): string | null {
  try {
    return validDeviceStreamSort(localStorage.getItem(AWAY_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function rememberDeviceStreamSortAway(value: string | null): void {
  const valid = validDeviceStreamSort(value);
  try {
    if (valid) localStorage.setItem(AWAY_STORAGE_KEY, valid);
    else localStorage.removeItem(AWAY_STORAGE_KEY);
  } catch {
    // Storage may be unavailable; playback still follows the account setting.
  }
}

/** The device value when it still applies: a fixed order always, a rule until a loaded profile
 *  list proves it missing. Null means the account value applies. */
export function applicableDeviceStreamSort(device: string | null, profiles: readonly SourceProfile[] | null): StreamOrder | null {
  const valid = validDeviceStreamSort(device);
  if (!valid) return null;
  const ruleId = valid.startsWith("rule:") ? valid.slice("rule:".length) : undefined;
  if (ruleId && profiles?.length && !profiles.some((profile) => profile.template === "rules" && profile.id === ruleId)) return null;
  return valid as StreamOrder;
}

export function effectiveStreamSort(
  account: string,
  device: string | null,
  profiles: readonly SourceProfile[] | null,
): StreamOrder {
  return applicableDeviceStreamSort(device, profiles) ?? resolveStreamSort(account, profiles);
}

export type StreamOrders = {
  /** The order lists start on and picks use now. */
  order: StreamOrder;
  /** The home order (deviceHome ?? accountHome). */
  home: StreamOrder;
  /** True only when away AND `order` differs from `home`. */
  awayInForce: boolean;
};

export function effectiveStreamOrders(input: {
  account: string;
  accountAway: string | undefined;
  device: string | null;
  deviceAway: string | null;
  profiles: readonly SourceProfile[] | null;
  away: boolean;
}): StreamOrders {
  const home = effectiveStreamSort(input.account, input.device, input.profiles);
  const order = input.away
    ? applicableDeviceStreamSort(input.deviceAway, input.profiles)
      ?? applicableDeviceStreamSort(input.accountAway ?? null, input.profiles)
      ?? home
    : home;
  return { order, home, awayInForce: input.away && order !== home };
}

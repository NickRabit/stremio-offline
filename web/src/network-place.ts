import { useSyncExternalStore } from "react";
import { api } from "./api";

let away = false;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** Last known answer; starts false (home) so nothing changes before one arrives. */
export function networkAway(): boolean {
  return away;
}

/** Called with every `x-network` header value and every /api/network answer.
 *  "away" → true, "home" → false, anything else ignored. Notifies subscribers
 *  only on a change. */
export function noteNetwork(value: string | boolean | null | undefined): void {
  const next = typeof value === "boolean"
    ? value
    : value === "away" ? true
      : value === "home" ? false
        : undefined;
  if (next === undefined || next === away) return;
  away = next;
  for (const listener of listeners) listener();
}

/** React hook over the same store (useSyncExternalStore). */
export function useNetworkAway(): boolean {
  return useSyncExternalStore(subscribe, networkAway, networkAway);
}

/** GET /api/network; on failure keeps the last value. */
export async function refreshNetwork(): Promise<void> {
  try {
    const answer = await api.network();
    if (typeof answer?.away === "boolean") noteNetwork(answer.away);
  } catch {
    // The last known place stays in force.
  }
}

/** Test helper: back to "home" with no subscribers' state lost. */
export function resetNetworkForTests(): void {
  noteNetwork(false);
}

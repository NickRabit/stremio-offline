import { log } from "./logger.js";
import type { SignInPolicy } from "./sign-in-policy.js";
import type { PendingSignIn, State, Store } from "./store.js";
import { secretTag } from "./totp.js";
import { findUserById } from "./users.js";

export function settleSignIn(state: State, marker: PendingSignIn, completed: boolean): void {
  const pending = state.pendingSignIns?.find((entry) => entry.id === marker.id);
  if (!pending) return;
  const account = findUserById(state.users ?? [], pending.userId);
  if (account && completed) {
    const seen = new Date(pending.at).toISOString();
    if (!account.lastSeenAt || account.lastSeenAt < seen) account.lastSeenAt = seen;
  } else if (account?.twoFactor && pending.recovery && secretTag(account.secret) === pending.recovery.secretTag) {
    const codes = account.twoFactor.recovery;
    if (!codes.includes(pending.recovery.hash)) codes.push(pending.recovery.hash);
  }
  state.pendingSignIns = state.pendingSignIns!.filter((entry) => entry.id !== marker.id);
}

/** Only an issuance committed by the login request is a success. Startup never issues a session. */
export async function reconcilePendingSignIns({ store, policy }: {
  store: Store;
  policy: SignInPolicy;
}): Promise<{ completed: number; dropped: number }> {
  return policy.exclusive(async (view) => {
    const markers = store.pendingSignIns();
    if (!policy.available || !markers.length) return { completed: 0, dropped: 0 };
    const committed = new Set<string>();
    for (const marker of markers) {
      if (await view.issuanceExists(marker.id)) committed.add(marker.id);
    }
    await store.update((state) => {
      for (const marker of markers) settleSignIn(state, marker, committed.has(marker.id));
    });
    const result = { completed: committed.size, dropped: markers.length - committed.size };
    log("INFO", "Pending sign-ins reconciled", result);
    return result;
  });
}

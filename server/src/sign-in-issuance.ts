import type { ClientAddress } from "./client-address.js";
import { log } from "./logger.js";
import type { SignInHistory } from "./sign-in-history.js";
import type { SignInPolicy } from "./sign-in-policy.js";
import type { Store } from "./store.js";
import { findUserById } from "./users.js";

// A success row older than the detail retention would be pruned at once, and its completion
// record may already be gone: such a marker is dropped instead of resurrecting an old sign-in.
const MARKER_MAX_AGE_MS = 30 * 24 * 3_600_000;

export async function reconcilePendingSignIns(deps: {
  store: Store;
  history: SignInHistory;
  policy: SignInPolicy;
  now(): number;
}): Promise<{ completed: number; dropped: number }> {
  const { store, history, policy } = deps;
  const markers = store.pendingSignIns();
  if (!policy.available || markers.length === 0) return { completed: 0, dropped: 0 };

  let completed = 0;
  let dropped = 0;
  await policy.exclusive(async (view) => {
    for (const marker of markers) {
      if (await view.issuanceExists(marker.id)) {
        completed += 1;
        continue;
      }

      if (deps.now() - marker.at > MARKER_MAX_AGE_MS) {
        dropped += 1;
        continue;
      }
      const account = findUserById(store.users(), marker.userId);
      const source: ClientAddress | undefined = marker.source === undefined
        ? undefined
        : { resolved: true, address: marker.source };
      const valid = account !== undefined
        && !account.disabled
        && !await view.isLocked({ kind: "account", id: marker.userId })
        && (source === undefined || !(await view.sourceBan(source)).banned);
      if (!valid) {
        dropped += 1;
        continue;
      }

      const prepared = history.prepare({
        outcome: "success",
        address: source ?? { resolved: false, peer: "unknown" },
        userId: marker.userId,
        device: marker.device,
      }, { id: marker.id, at: marker.at });
      await view.commit([
        ...prepared.statements,
        {
          sql: "INSERT INTO sign_in_issuances (id, completed_at) VALUES (?, ?)",
          params: [marker.id, marker.at],
        },
      ]);
      history.commitWith(prepared);
      completed += 1;
    }
  });

  const handled = new Set(markers.map((marker) => marker.id));
  await store.update((state) => {
    state.pendingSignIns = (state.pendingSignIns ?? []).filter((marker) => !handled.has(marker.id));
  });

  if (completed !== 0 || dropped !== 0) {
    log("INFO", "Pending sign-ins reconciled", { completed, dropped });
  }
  return { completed, dropped };
}

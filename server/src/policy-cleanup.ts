import type { log } from "./logger.js";
import type { SignInPolicy } from "./sign-in-policy.js";
import type { Store } from "./store.js";

export async function applyPendingPolicyCleanups(deps: {
  store: Store;
  policy: SignInPolicy;
  log: typeof log;
}): Promise<number> {
  const markers = deps.store.pendingPolicyCleanups();
  if (markers.length === 0) return 0;

  for (const marker of markers) {
    const applied = await deps.policy.clear(marker.id, marker.scope);
    if (applied) {
      deps.log("WARN", "Sign-in bans and locks were cleared after account recovery", {
        scope: marker.scope.kind,
      });
    }
  }

  const handled = new Set(markers.map(({ id }) => id));
  await deps.store.update((state) => {
    state.pendingPolicyCleanups = (state.pendingPolicyCleanups ?? [])
      .filter(({ id }) => !handled.has(id));
  });
  return markers.length;
}

import type { AppDatabase } from "../storage/app-database.js";
import type { NotificationStore } from "./store.js";
import { recipientsFor, type NotificationRecipient } from "./types.js";

/** Tells the administrators that a scheduled backup failed. `after` names the last good backup:
 *  the pass that fails again every few hours stays quiet until one succeeds, also across a
 *  restart, and reminds once the first event has been pruned. */
export function createBackupNotifier(deps: {
  database: AppDatabase | undefined;
  store: NotificationStore;
  users: () => readonly NotificationRecipient[];
}): (after: string | undefined) => Promise<void> {
  return async (after) => {
    if (!deps.database) return;
    const dedupeKey = `backup:${after ?? "none"}`;
    const told = new Set((await deps.database.all<{ owner: string }>(
      "SELECT owner FROM notification_events WHERE dedupe_key = ?", [dedupeKey],
    )).map(({ owner }) => owner));
    const statements = deps.store.stage(
      recipientsFor("backup.failed", undefined, deps.users(), (id) => deps.store.prefsFor(id))
        .filter((recipient) => !told.has(recipient))
        .map((recipient) => ({ kind: "backup.failed" as const, recipient, dedupeKey, subject: {} })),
    );
    if (statements.length) await deps.database.batch(statements);
  };
}

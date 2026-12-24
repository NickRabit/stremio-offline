import type { AppDatabase } from "../storage/app-database.js";
import type { NotificationStore } from "./store.js";
import { recipientsFor, type NotificationRecipient } from "./types.js";

const OPEN = "backup:open";

/** Tells the administrators that scheduled backups stopped working: once per outage, also across
 *  a restart, with a reminder after the first event has been pruned. The event itself marks the
 *  outage; a good backup renames it, and nothing is written while the state stays the same. */
export function createBackupNotifier(deps: {
  database: AppDatabase | undefined;
  store: NotificationStore;
  users: () => readonly NotificationRecipient[];
}): { failed(): Promise<void>; healthy(): Promise<void> } {
  const open = async (database: AppDatabase) =>
    database.all<{ id: string; owner: string }>("SELECT id, owner FROM notification_events WHERE dedupe_key = ?", [OPEN]);
  return {
    async failed() {
      if (!deps.database) return;
      const told = new Set((await open(deps.database)).map(({ owner }) => owner));
      const statements = deps.store.stage(
        recipientsFor("backup.failed", undefined, deps.users(), (id) => deps.store.prefsFor(id))
          .filter((recipient) => !told.has(recipient))
          .map((recipient) => ({ kind: "backup.failed" as const, recipient, dedupeKey: OPEN, subject: {} })),
      );
      if (statements.length) await deps.database.batch(statements);
    },
    async healthy() {
      if (!deps.database || !(await open(deps.database)).length) return;
      await deps.database.run("UPDATE notification_events SET dedupe_key = 'backup:' || id WHERE dedupe_key = ?", [OPEN]);
    },
  };
}

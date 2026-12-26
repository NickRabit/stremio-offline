import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

/** Checks the database of a backup, and in a staged copy settles what must not repeat itself.
 *  `destinations` are the places notifications may still go to; without them only the check runs. */
const { file, destinations } = workerData as { file: string; destinations?: string[] };

const database = new DatabaseSync(file, { readOnly: destinations === undefined });
try {
  const verdict = String(Object.values(database.prepare("PRAGMA quick_check(1)").get() ?? {})[0] ?? "");
  if (verdict !== "ok") throw new Error(`The database is damaged: ${verdict}`);
  const schemaVersion = Number(database.prepare("PRAGMA user_version").get()?.user_version ?? 0);
  if (destinations) {
    database.exec("PRAGMA foreign_keys = ON");
    const has = (table: string) => database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) !== undefined;
    database.exec("BEGIN IMMEDIATE");
    // What waited to be sent then was sent long ago.
    if (has("tracker_outbox")) database.exec("DELETE FROM tracker_outbox");
    // Half-made account changes to announce: the accounts are today's and are not changing.
    if (has("security_intents")) database.exec("DELETE FROM security_intents");
    if (has("notification_deliveries")) database.exec("DELETE FROM notification_deliveries WHERE state NOT IN ('sent', 'dropped')");
    // Nor are marks for a media server, which has had newer ones since.
    if (has("personal_rows")) database.exec("UPDATE personal_rows SET data = json_remove(data, '$.unsent') WHERE domain = 'remoteMedia' AND json_type(data, '$.unsent') IS NOT NULL");
    // Episodes that came out before now were announced by the data being replaced.
    if (has("notification_prefs")) {
      database.prepare("UPDATE notification_prefs SET data = json_set(data, '$.releaseSince', ?) WHERE json_type(data, '$.releaseSince') = 'text'").run(new Date().toISOString());
    }
    if (has("notification_destinations")) {
      const kept = new Set(destinations);
      const remove = database.prepare("DELETE FROM notification_destinations WHERE id = ?");
      for (const { id } of database.prepare("SELECT id FROM notification_destinations").all()) if (!kept.has(String(id))) remove.run(String(id));
    }
    database.exec("COMMIT");
  }
  parentPort?.postMessage({ schemaVersion });
} finally {
  database.close();
}

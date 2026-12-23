import { backup, DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

/** Copies a live database into one self-contained file. The copy reads through a connection of
 *  its own, so in WAL mode it sees a single moment while the application keeps writing. */
const { source, target, wal } = workerData as { source: string; target: string; wal: boolean };
// One step holds one snapshot. Without WAL a long read would block the writers instead, so the
// copy goes in short steps there and SQLite restarts it when the database changed meanwhile.
const PAGES_PER_STEP = wal ? 0x7fffffff : 1000;

const from = new DatabaseSync(source, { readOnly: true });
try {
  from.exec("PRAGMA busy_timeout = 5000");
  if (wal) {
    // A read inside a transaction fixes the moment; the copy below keeps to it.
    from.exec("BEGIN");
    from.prepare("SELECT count(*) FROM sqlite_schema").get();
  }
  parentPort?.postMessage("snapshot");
  await backup(from, target, { rate: PAGES_PER_STEP });
} finally {
  from.close();
}
const copy = new DatabaseSync(target);
try {
  // The header says WAL like the original's; one file without companions is easier to restore.
  copy.exec("PRAGMA journal_mode = DELETE");
  const verdict = String(Object.values(copy.prepare("PRAGMA quick_check(1)").get() ?? {})[0] ?? "");
  if (verdict !== "ok") throw new Error(`The copied database is damaged: ${verdict}`);
} finally {
  copy.close();
}
parentPort?.postMessage("done");

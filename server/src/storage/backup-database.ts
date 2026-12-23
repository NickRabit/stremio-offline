import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const workerUrl = new URL(`./sqlite-backup-worker${extname(fileURLToPath(import.meta.url))}`, import.meta.url);

/** Writes a consistent copy of the open database to `target`, off the main thread and off the
 *  application's own database worker, so neither waits for the disk. */
export function backupDatabase(
  info: { file: string; journalMode: "wal" | "delete" },
  target: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const worker = new Worker(workerUrl, { workerData: { source: info.file, target, wal: info.journalMode === "wal" } });
    let done = false;
    const abort = () => { void worker.terminate(); };
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("message", () => { done = true; });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      signal?.removeEventListener("abort", abort);
      if (done && code === 0) resolve();
      else reject(signal?.aborted ? signal.reason : new Error(`The database copy ended early (code ${code}).`));
    });
  });
}

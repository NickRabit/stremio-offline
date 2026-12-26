import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const workerUrl = new URL(`./sqlite-restore-worker${extname(fileURLToPath(import.meta.url))}`, import.meta.url);

/** Reads a whole database that nobody has open, off the main thread, and answers with its schema
 *  number. With `destinations` it is a staged copy, and what must not be sent again is dropped. */
export function checkDatabase(file: string, destinations?: string[]): Promise<{ schemaVersion: number }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { workerData: { file, ...(destinations ? { destinations } : {}) } });
    let result: { schemaVersion: number } | undefined;
    worker.on("message", (message: { schemaVersion: number }) => { result = message; });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (result && code === 0) resolve(result);
      else reject(new Error(`The database check ended early (code ${code}).`));
    });
  });
}

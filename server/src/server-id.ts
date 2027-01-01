import { createHash, randomUUID } from "node:crypto";
import type { AppDatabase } from "./storage/app-database.js";
import { testInstance } from "./test-instance.js";

const KEY = "server.id";

/** Which server this is, whatever address it is reached at. Told only to somebody signed in, so that
 *  an app can keep one set of saved films for its home and its outside address. It is written once and
 *  travels with the data; a test instance runs on a copy of them and has to be another server. */
export async function readServerId(database: AppDatabase): Promise<string> {
  const select = () => database.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [KEY]);
  let known = await select();
  if (!known) {
    await database.run("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)", [KEY, randomUUID()]);
    known = await select();
  }
  if (!known) throw new Error("The server identifier could not be stored.");
  return testInstance() ? createHash("sha256").update(`test-instance\n${known.value}`).digest("hex").slice(0, 32) : known.value;
}

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createRenameEntry } from "./library-rename-entry.js";
import type { RenameRequest } from "./library-rename-recovery.js";
import type { LibraryRecord } from "./libraries.js";
import { PathReservations } from "./path-reservations.js";

test("a queued rename asks for both rights right before it touches the file", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "rename-entry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "Heat.mkv"), "x");
  const asked: string[] = [];
  let request: RenameRequest | undefined;
  const rename = createRenameEntry({
    store: { libraries: () => [{ id: "lib_0000000a", name: "Films", root, type: "movie", enabled: true, order: 0 } as unknown as LibraryRecord] },
    rights: { require: async () => () => { asked.push("here"); } },
    carveOutsOf: () => new Set(),
    healthOf: () => ({ unreachable: false }) as never,
    fileExists: async () => false,
    libraryPathBusy: async () => undefined,
    pathReservations: new PathReservations(),
    renameLibraryItem: async (sent) => { request = sent; },
    invalidateLibrary: () => undefined,
  });
  await rename("lib_0000000a/Heat.mkv", "Heat (1995)", { id: "bob" }, { queued: true, stillMay: () => { asked.push("there"); } });
  asked.length = 0;
  request!.stillMay?.();
  assert.deepEqual(asked, ["here", "there"]);
});

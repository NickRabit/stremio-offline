import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LibrarySeenStore } from "./library-seen.js";

const file = (relative: string, size: number, modified: string) => ({ relative, size, modified });
const seenFile = (dataDir: string) => path.join(dataDir, "library-seen.json");

async function withStore(run: (store: LibrarySeenStore, dataDir: string) => Promise<void>) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "seen-store-"));
  const store = new LibrarySeenStore(dataDir);
  try {
    await store.load();
    await run(store, dataDir);
  } finally {
    await store.flush();
    await rm(dataDir, { recursive: true, force: true });
  }
}

test("the first complete walk is the baseline and never reaches the row", async () => {
  await withStore(async (store) => {
    store.observe("lib_a", [file("Films/Heat.mkv", 10, "2025-12-01T00:00:00.000Z")], new Date("2026-01-01T00:00:00.000Z"));
    assert.deepEqual(store.recent(["lib_a"], 60), []);
  });
});

test("an unchanged walk does not write, while a changed walk does", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "seen-store-"));
  let writes = 0;
  const store = new LibrarySeenStore(dataDir, {
    writeState: async (target, data) => {
      writes += 1;
      await writeFile(target, data, { mode: 0o600 });
    },
  });
  try {
    await store.load();
    const walk = [file("Films/Heat.mkv", 10, "2025-12-01T00:00:00.000Z")];
    store.observe("lib_a", walk, new Date("2026-01-01T00:00:00.000Z"));
    await store.flush();
    assert.equal(writes, 1, "the first baseline is stored");

    store.observe("lib_a", walk, new Date("2026-02-01T00:00:00.000Z"));
    await store.flush();
    assert.equal(writes, 1, "nothing changed on the second walk");

    store.observe("lib_a", [...walk, file("Films/New.mkv", 20, "2026-02-02T00:00:00.000Z")], new Date("2026-03-01T00:00:00.000Z"));
    await store.flush();
    assert.equal(writes, 2, "the new file is stored");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a library that reads as empty for a while is not news when its disk returns", async () => {
  await withStore(async (store) => {
    const walk = [file("Films/Heat.mkv", 10, "2025-12-01T00:00:00.000Z")];
    store.observe("lib_a", walk, new Date("2026-01-01T00:00:00.000Z"));
    store.observe("lib_a", [], new Date("2026-02-01T00:00:00.000Z"));
    store.observe("lib_a", [...walk, file("Films/New.mkv", 20, "2026-02-02T00:00:00.000Z")], new Date("2026-03-01T00:00:00.000Z"));
    assert.deepEqual(store.recent(["lib_a"], 60).map((entry) => entry.relative), ["Films/New.mkv"]);
  });
});

test("a file that arrives on a later walk is stamped", async () => {
  await withStore(async (store) => {
    store.observe("lib_a", [], new Date("2026-01-01T00:00:00.000Z"));
    store.observe("lib_a", [file("Films/New.mkv", 20, "2026-02-01T00:00:00.000Z")], new Date("2026-02-02T00:00:00.000Z"));
    assert.deepEqual(store.recent(["lib_a"], 60), [{ libraryId: "lib_a", relative: "Films/New.mkv", at: "2026-02-02T00:00:00.000Z" }]);
  });
});

test("a vanished path that reappears with the same fingerprint keeps its first-seen stamp", async () => {
  await withStore(async (store) => {
    store.observe("lib_a", [], new Date("2026-01-01T00:00:00.000Z"));
    store.observe("lib_a", [file("Films/Ep1.mkv", 100, "2026-01-05T00:00:00.000Z")], new Date("2026-02-01T00:00:00.000Z"));
    store.observe("lib_a", [file("Show/S01/Ep1.mkv", 100, "2026-01-05T00:00:00.000Z")], new Date("2026-03-01T00:00:00.000Z"));
    assert.deepEqual(store.recent(["lib_a"], 60), [{ libraryId: "lib_a", relative: "Show/S01/Ep1.mkv", at: "2026-02-01T00:00:00.000Z" }]);
  });
});

test("a moved baseline file stays out of the row", async () => {
  await withStore(async (store) => {
    store.observe("lib_a", [file("Films/Old.mkv", 100, "2025-12-01T00:00:00.000Z")], new Date("2026-01-01T00:00:00.000Z"));
    store.observe("lib_a", [file("Films/New.mkv", 100, "2025-12-01T00:00:00.000Z")], new Date("2026-02-01T00:00:00.000Z"));
    assert.deepEqual(store.recent(["lib_a"], 60), []);
  });
});

test("a cross-library hand move keeps its original first-seen date when observation is deferred", async () => {
  await withStore(async (store) => {
    store.observe("lib_a", [], new Date("2026-01-01T00:00:00.000Z"));
    store.observe("lib_b", [], new Date("2026-01-01T00:00:00.000Z"));
    store.observe("lib_a", [file("Old.mkv", 10, "2026-01-02T00:00:00.000Z")], new Date("2026-02-01T00:00:00.000Z"));
    store.move("lib_a", "Old.mkv", "lib_b", "New.mkv");
    store.observe("lib_a", [], new Date("2026-03-01T00:00:00.000Z"));
    store.observe("lib_b", [file("New.mkv", 10, "2026-01-02T00:00:00.000Z")], new Date("2026-03-01T00:00:00.000Z"));
    assert.deepEqual(store.recent(["lib_b"], 10), [
      { libraryId: "lib_b", relative: "New.mkv", at: "2026-02-01T00:00:00.000Z" },
    ]);
  });
});

test("a fingerprint shared by two vanished paths is ambiguous, so the new file is stamped", async () => {
  await withStore(async (store) => {
    store.observe("lib_a", [], new Date("2026-01-01T00:00:00.000Z"));
    store.observe("lib_a", [
      file("A.mkv", 100, "2026-01-05T00:00:00.000Z"),
      file("B.mkv", 100, "2026-01-05T00:00:00.000Z"),
    ], new Date("2026-02-01T00:00:00.000Z"));
    store.observe("lib_a", [file("C.mkv", 100, "2026-01-05T00:00:00.000Z")], new Date("2026-03-01T00:00:00.000Z"));
    assert.deepEqual(store.recent(["lib_a"], 60), [{ libraryId: "lib_a", relative: "C.mkv", at: "2026-03-01T00:00:00.000Z" }]);
  });
});

test("a file missing from a complete walk is dropped", async () => {
  await withStore(async (store) => {
    store.observe("lib_a", [], new Date("2026-01-01T00:00:00.000Z"));
    store.observe("lib_a", [
      file("A.mkv", 1, "2026-01-05T00:00:00.000Z"),
      file("B.mkv", 2, "2026-01-05T00:00:00.000Z"),
    ], new Date("2026-02-01T00:00:00.000Z"));
    store.observe("lib_a", [file("A.mkv", 1, "2026-01-05T00:00:00.000Z")], new Date("2026-03-01T00:00:00.000Z"));
    assert.deepEqual(store.recent(["lib_a"], 60).map((entry) => entry.relative), ["A.mkv"]);
  });
});

test("add before a baseline is a no-op", async () => {
  await withStore(async (store) => {
    store.add("lib_a", "A.mkv", 7, 1234, new Date("2026-01-01T00:00:00.000Z"));
    assert.deepEqual(store.recent(["lib_a"], 60), []);
  });
});

test("add stamps one new file once the library has a baseline and never overwrites a known one", async () => {
  await withStore(async (store) => {
    store.observe("lib_a", [], new Date("2026-01-01T00:00:00.000Z"));
    store.add("lib_a", "A.mkv", 7, 1234, new Date("2026-01-02T00:00:00.000Z"));
    store.add("lib_a", "A.mkv", 9, 9999, new Date("2026-01-03T00:00:00.000Z"));
    assert.deepEqual(store.recent(["lib_a"], 60), [{ libraryId: "lib_a", relative: "A.mkv", at: "2026-01-02T00:00:00.000Z" }]);
  });
});

test("recent is newest first, ties go by path, and the limit bounds it", async () => {
  await withStore(async (store) => {
    store.observe("lib_a", [], new Date("2026-01-01T00:00:00.000Z"));
    store.observe("lib_a", [file("B.mkv", 1, "2026-01-04T00:00:00.000Z")], new Date("2026-02-01T00:00:00.000Z"));
    store.observe("lib_a", [
      file("B.mkv", 1, "2026-01-04T00:00:00.000Z"),
      file("A.mkv", 2, "2026-01-05T00:00:00.000Z"),
    ], new Date("2026-02-02T00:00:00.000Z"));
    store.observe("lib_a", [
      file("B.mkv", 1, "2026-01-04T00:00:00.000Z"),
      file("A.mkv", 2, "2026-01-05T00:00:00.000Z"),
      file("C.mkv", 3, "2026-01-06T00:00:00.000Z"),
    ], new Date("2026-02-02T00:00:00.000Z"));
    assert.deepEqual(store.recent(["lib_a"], 60).map((entry) => entry.relative), ["A.mkv", "C.mkv", "B.mkv"]);
    assert.deepEqual(store.recent(["lib_a"], 2).map((entry) => entry.relative), ["A.mkv", "C.mkv"]);
  });
});

test("recent keeps the same top rows as the full locale sort on ISO timestamps", async () => {
  await withStore(async (store) => {
    const internals = store as unknown as {
      state: { libraries: Record<string, { baselineAt: string; files: Record<string, { at: string; size: number; mtimeMs: number; baseline?: true }> }> };
    };
    const libraries = { lib_a: { baselineAt: "2026-01-01T00:00:00.000Z", files: {} }, lib_b: { baselineAt: "2026-01-01T00:00:00.000Z", files: {} } } as typeof internals.state.libraries;
    for (let index = 0; index < 200; index += 1) {
      const libraryId = index % 2 ? "lib_b" : "lib_a";
      const at = new Date(Date.parse("2026-01-01T00:00:00.000Z") + (index % 7) * 1000).toISOString();
      libraries[libraryId]!.files[`Film ${String(index).padStart(3, "0")}.mkv`] = { at, size: index, mtimeMs: index };
    }
    libraries.lib_a.files["Baseline.mkv"] = {
      at: "2026-02-01T00:00:00.000Z", size: 0, mtimeMs: 0, baseline: true,
    };
    internals.state.libraries = libraries;

    const oracle = Object.entries(libraries).flatMap(([libraryId, library]) =>
      Object.entries(library.files)
        .filter(([, file]) => !file.baseline)
        .map(([relative, file]) => ({ libraryId, relative, at: file.at })))
      .sort((left, right) =>
        right.at.localeCompare(left.at) || left.relative.localeCompare(right.relative) || left.libraryId.localeCompare(right.libraryId))
      .slice(0, 25);
    assert.deepEqual(store.recent(["lib_a", "lib_b"], 25), oracle);
  });
});

test("filesUnder matches whole path segments and keeps only videos", async () => {
  await withStore(async (store) => {
    store.observe("lib_a", [
      file("Films/A/One.mkv", 1, "2026-01-01T00:00:00.000Z"),
      file("Films/A/Sub/Two.mp4", 1, "2026-01-01T00:00:00.000Z"),
      file("Films/AB/Other.mkv", 1, "2026-01-01T00:00:00.000Z"),
      file("Films/A/notes.txt", 1, "2026-01-01T00:00:00.000Z"),
    ], new Date("2026-01-01T00:00:00.000Z"));

    assert.deepEqual(store.filesUnder("lib_a", "Films/A").sort(), ["Films/A/One.mkv", "Films/A/Sub/Two.mp4"]);
  });
});

test("forget drops one library's data and leaves the others", async () => {
  await withStore(async (store) => {
    store.observe("lib_a", [], new Date("2026-01-01T00:00:00.000Z"));
    store.observe("lib_b", [], new Date("2026-01-01T00:00:00.000Z"));
    store.observe("lib_a", [file("A.mkv", 1, "2026-01-04T00:00:00.000Z")], new Date("2026-02-01T00:00:00.000Z"));
    store.observe("lib_b", [file("B.mkv", 1, "2026-01-04T00:00:00.000Z")], new Date("2026-02-01T00:00:00.000Z"));
    await store.forget("lib_a");
    assert.deepEqual(store.recent(["lib_a", "lib_b"], 60).map((entry) => entry.relative), ["B.mkv"]);
  });
});

test("a damaged file is copied aside and the store starts empty", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "seen-store-"));
  try {
    await writeFile(seenFile(dataDir), "{ not json");
    const store = new LibrarySeenStore(dataDir);
    await store.load();
    assert.deepEqual(store.recent(["lib_a"], 60), []);
    const preserved = (await readdir(dataDir)).filter((name) => name.startsWith("library-seen.json.damaged-"));
    assert.equal(preserved.length, 1);
    assert.equal(await readFile(path.join(dataDir, preserved[0]!), "utf8"), "{ not json");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("a foreign-version file is copied aside and the store starts empty", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "seen-store-"));
  try {
    await writeFile(seenFile(dataDir), JSON.stringify({ version: 2, libraries: {} }));
    const store = new LibrarySeenStore(dataDir);
    await store.load();
    assert.deepEqual(store.recent(["lib_a"], 60), []);
    assert.equal((await readdir(dataDir)).filter((name) => name.startsWith("library-seen.json.damaged-")).length, 1);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("the index round-trips through its file", async () => {
  await withStore(async (store, dataDir) => {
    store.observe("lib_a", [], new Date("2026-01-01T00:00:00.000Z"));
    store.observe("lib_a", [file("Films/New.mkv", 20, "2026-01-05T00:00:00.000Z")], new Date("2026-02-02T00:00:00.000Z"));
    await store.flush();

    const raw = JSON.parse(await readFile(seenFile(dataDir), "utf8")) as { version: number; libraries: Record<string, { baselineAt: string; files: Record<string, { at: string }> }> };
    assert.equal(raw.version, 1);
    assert.equal(raw.libraries.lib_a!.baselineAt, "2026-01-01T00:00:00.000Z");
    assert.equal(raw.libraries.lib_a!.files["Films/New.mkv"]!.at, "2026-02-02T00:00:00.000Z");

    const reloaded = new LibrarySeenStore(dataDir);
    await reloaded.load();
    assert.deepEqual(reloaded.recent(["lib_a"], 60), [{ libraryId: "lib_a", relative: "Films/New.mkv", at: "2026-02-02T00:00:00.000Z" }]);
  });
});

test("a write that failed is made by the next flush", async () => {
  await withStore(async (store, dataDir) => {
    store.observe("lib_a", [], new Date("2026-01-01T00:00:00.000Z"));
    store.observe("lib_a", [file("Films/New.mkv", 20, "2026-02-01T00:00:00.000Z")], new Date("2026-02-02T00:00:00.000Z"));
    // A directory where the temporary file goes makes the write fail, the way a full disk would.
    await mkdir(`${seenFile(dataDir)}.tmp`);
    await store.flush();
    await rm(`${seenFile(dataDir)}.tmp`, { recursive: true });
    await store.flush();
    assert.match(await readFile(seenFile(dataDir), "utf8"), /Films\/New\.mkv/, "the stamp the failed write carried reaches the disk");
  });
});

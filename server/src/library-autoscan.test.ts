import assert from "node:assert/strict";
import { test } from "node:test";
import { LibraryAutoScan, type LibraryAutoScanOpts } from "./library-autoscan.js";
import type { ScanState } from "./library-scan.js";
import type { FoundFile } from "./library.js";

const idle = (): ScanState => ({ status: "idle", total: 0, done: 0, matched: 0, skipped: 0, failed: 0, remaining: [] });
const file = (relative: string, size = 1, modified = "2026-01-01T00:00:00.000Z"): FoundFile => ({ relative, size, modified });

const harness = (overrides: Partial<LibraryAutoScanOpts> = {}) => {
  const state = {
    libraries: [{ id: "lib_aaaaaaaa", files: [file("lib_aaaaaaaa/Foo/a.mkv")] }],
    present: true,
    status: idle(), enabled: true, busy: false,
    starts: 0, scanned: [] as string[][],
  };
  const auto = new LibraryAutoScan({
    enabled: () => state.enabled,
    libraries: async () => (state.present
      ? state.libraries.map((library) => ({ id: library.id, files: async () => library.files }))
      : []),
    status: () => state.status,
    start: async (libraryIds) => { state.starts += 1; state.scanned.push(libraryIds); return { ...idle(), status: "running" }; },
    busy: () => state.busy,
    ...overrides,
  });
  return { auto, state };
};

test("the first check after a restart scans, an unchanged tree then does not", async () => {
  const { auto, state } = harness();
  assert.equal(await auto.check("startup"), true);
  assert.equal(state.starts, 1);
  assert.equal(await auto.check("interval"), false, "nothing changed, so the catalogues are asked nothing");
  assert.equal(state.starts, 1);
});

test("automatic startup work waits for the configured delay", async () => {
  const { auto, state } = harness({ startupDelayMs: 30 });
  try {
    auto.start();
    assert.equal(state.starts, 0, "starting the watcher does not immediately scan the libraries");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(state.starts, 1, "the startup check runs after the delay");
  } finally { auto.stop(); }
});

test("a copied file changes the fingerprint and starts a scan", async () => {
  const { auto, state } = harness();
  await auto.check("startup");
  state.libraries[0]!.files = [...state.libraries[0]!.files, file("lib_aaaaaaaa/Bar/b.mkv")];
  assert.equal(await auto.check("watch"), true);
  assert.equal(state.starts, 2);
});

test("a replaced file of another size is a change too", async () => {
  const { auto, state } = harness();
  await auto.check("startup");
  state.libraries[0]!.files = [file("lib_aaaaaaaa/Foo/a.mkv", 2)];
  assert.equal(await auto.check("interval"), true);
});

test("switched off, busy, or already scanning means no automatic run", async () => {
  const { auto, state } = harness();
  state.enabled = false;
  assert.equal(await auto.check("interval"), false);
  state.enabled = true;
  state.busy = true;
  assert.equal(await auto.check("interval"), false);
  state.busy = false;
  state.status = { ...idle(), status: "running" };
  assert.equal(await auto.check("interval"), false);
  assert.equal(state.starts, 0);
});

test("only the library that moved is scanned", async () => {
  const { auto, state } = harness();
  state.libraries = [
    { id: "lib_aaaaaaaa", files: [file("lib_aaaaaaaa/Foo/a.mkv")] },
    { id: "lib_bbbbbbbb", files: [file("lib_bbbbbbbb/Show/01.mkv")] },
  ];
  await auto.check("startup");
  assert.deepEqual(state.scanned, [["lib_aaaaaaaa", "lib_bbbbbbbb"]], "the first check has no baseline for either library");

  state.libraries[1]!.files = [...state.libraries[1]!.files, file("lib_bbbbbbbb/Show/02.mkv")];
  assert.equal(await auto.check("interval"), true);
  assert.deepEqual(state.scanned, [["lib_aaaaaaaa", "lib_bbbbbbbb"], ["lib_bbbbbbbb"]]);
  assert.equal(await auto.check("interval"), false, "the other library did not move");
});

test("two changes are handed over together, never widened to a full run", async () => {
  const { auto, state } = harness();
  state.libraries = [
    { id: "lib_aaaaaaaa", files: [file("lib_aaaaaaaa/Foo/a.mkv")] },
    { id: "lib_bbbbbbbb", files: [file("lib_bbbbbbbb/Show/01.mkv")] },
  ];
  await auto.check("startup");

  state.libraries[0]!.files = [...state.libraries[0]!.files, file("lib_aaaaaaaa/Bar/b.mkv")];
  state.libraries[1]!.files = [...state.libraries[1]!.files, file("lib_bbbbbbbb/Show/02.mkv")];
  assert.equal(await auto.check("interval"), true);
  assert.deepEqual(state.scanned.at(-1), ["lib_aaaaaaaa", "lib_bbbbbbbb"], "both moved libraries are named");
  assert.equal(await auto.check("interval"), false, "and nothing repeats");
});

test("forgetting a library makes the next check treat it as newly eligible", async () => {
  const { auto, state } = harness();
  await auto.check("startup");
  assert.equal(state.starts, 1);

  assert.equal(await auto.check("interval"), false, "an unchanged tree on its own starts nothing");
  auto.invalidate("lib_aaaaaaaa");
  assert.equal(await auto.check("interval"), true, "a forgotten fingerprint is checked though the files did not move");
  assert.deepEqual(state.scanned.at(-1), ["lib_aaaaaaaa"]);
  assert.equal(await auto.check("interval"), false, "and it is remembered again");
});

test("a library that is not in the list right now keeps its fingerprint", async () => {
  const { auto, state } = harness();
  await auto.check("startup");
  assert.equal(state.starts, 1);

  state.present = false;
  assert.equal(await auto.check("interval"), false, "an unplugged disk is not a tree that lost everything");
  state.present = true;
  assert.equal(await auto.check("interval"), false, "it came back unchanged, so nothing is rescanned");
  assert.equal(state.starts, 1);

  state.libraries[0]!.files = [file("lib_aaaaaaaa/Foo/a.mkv", 5)];
  assert.equal(await auto.check("interval"), true);
  assert.equal(state.starts, 2);
});

test("a manual scan becomes the baseline, so no automatic run repeats it", async () => {
  const { auto, state } = harness();
  await auto.remember();
  assert.equal(await auto.check("interval"), false);
  assert.equal(state.starts, 0);
});

test("a failing start is reported, not thrown, and the same tree is tried again", async () => {
  let fail = true;
  const { auto, state } = harness({
    start: async () => {
      if (fail) throw new Error("addons are down");
      state.starts += 1;
      return { status: "running", total: 0, done: 0, matched: 0, skipped: 0, failed: 0, remaining: [] };
    },
  });
  assert.equal(await auto.check("startup"), false);
  fail = false;
  assert.equal(await auto.check("interval"), true, "the unchanged tree is retried, the failure was not remembered");
  assert.equal(state.starts, 1);
});

test("a new NFO file is a change only for a library that reads them", async () => {
  let nfo: string[] | undefined = [];
  const scanned: string[][] = [];
  const { auto } = harness({
    libraries: async () => [{ id: "lib_aaaaaaaa", files: async () => [file("lib_aaaaaaaa/Foo/a.mkv")], ...(nfo ? { nfo: async () => nfo! } : {}) }],
    start: async (libraryIds) => { scanned.push(libraryIds); return { ...idle(), status: "running" }; },
  });
  await auto.check("startup");
  assert.equal(await auto.check("interval"), false);
  nfo = ["lib_aaaaaaaa/Foo/movie.nfo"];
  assert.equal(await auto.check("interval"), true);
  assert.equal(await auto.check("interval"), false);
  nfo = ["lib_aaaaaaaa/Foo/a.nfo"];
  assert.equal(await auto.check("interval"), true, "another name is another file");
  nfo = undefined;
  assert.equal(await auto.check("interval"), true, "the switch itself is a change");
  assert.equal(await auto.check("interval"), false);
  assert.equal(scanned.length, 4);
});

test("a check that only met somebody else's run keeps what it had found", async () => {
  let joined = true;
  const { auto } = harness({ start: async () => ({ ...idle(), status: "running", ...(joined ? { joined: true } : {}) }) });
  await auto.remember();
  auto.retry("lib_aaaaaaaa");
  assert.equal(await auto.check("interval"), false);
  joined = false;
  assert.equal(await auto.check("interval"), true);
  assert.equal(await auto.check("interval"), false);
});

test("a run of one library leaves what is new in another to be found", async () => {
  const { auto, state } = harness();
  state.libraries = [
    { id: "lib_aaaaaaaa", files: [file("lib_aaaaaaaa/Foo/a.mkv")] },
    { id: "lib_bbbbbbbb", files: [file("lib_bbbbbbbb/Show/01.mkv")] },
  ];
  await auto.remember("lib_aaaaaaaa");
  assert.equal(await auto.check("interval"), true);
  assert.deepEqual(state.scanned, [["lib_bbbbbbbb"]]);
});

test("a library with an unanswered title is due again until a run has started", async () => {
  let refuse = true;
  const scanned: string[][] = [];
  const { auto } = harness({
    start: async (libraryIds) => {
      if (refuse) throw new Error("not now");
      scanned.push(libraryIds);
      return { ...idle(), status: "running" };
    },
  });
  await auto.remember();
  auto.retry("lib_aaaaaaaa");
  assert.equal(await auto.check("interval"), false);
  refuse = false;
  assert.equal(await auto.check("interval"), true, "a start that failed does not lose the debt");
  assert.deepEqual(scanned, [["lib_aaaaaaaa"]]);
  assert.equal(await auto.check("interval"), false);
});

test("a file copied in while somebody watches is found once they stop, not hours later", async () => {
  const { auto, state } = harness({ startupDelayMs: 60_000, laterMs: 15 });
  try {
    auto.start();
    await auto.check("startup");
    state.libraries[0]!.files = [...state.libraries[0]!.files, file("lib_aaaaaaaa/Bar/b.mkv")];
    state.busy = true;
    assert.equal(await auto.check("watch"), false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(state.starts, 1, "nothing starts beside the playback");
    state.busy = false;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(state.starts, 2);
  } finally { auto.stop(); }
});

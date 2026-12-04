import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { FilmSeriesBackfill, type FilmSeriesBackfillDeps } from "./film-series-backfill.js";
import { FilmSeriesMembers } from "./film-series-members.js";
import {
  openAppDatabase,
  StorageError,
  type AppDatabase,
} from "./storage/app-database.js";

const IDLE_MS = 10_000;
const PAUSE_MS = 100;

function abortableSleep(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function onePassSleeper() {
  const calls: number[] = [];
  let announceIdle!: () => void;
  const idleReached = new Promise<void>((resolve) => { announceIdle = resolve; });
  return {
    calls,
    idleReached,
    sleep: (ms: number, signal: AbortSignal) => {
      calls.push(ms);
      if (ms === IDLE_MS) {
        announceIdle();
        return abortableSleep(signal);
      }
      return Promise.resolve();
    },
  };
}

interface SleepWaiter {
  ms: number;
  resolve(): void;
}

function manualSleeper() {
  const waiters: SleepWaiter[] = [];
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
    listeners.clear();
  };
  return {
    sleep: (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const waiter = { ms, resolve };
      waiters.push(waiter);
      signal.addEventListener("abort", () => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        changed();
        resolve();
      }, { once: true });
      changed();
    }),
    async next(ms: number): Promise<void> {
      for (;;) {
        const index = waiters.findIndex((waiter) => waiter.ms === ms);
        if (index >= 0) {
          waiters.splice(index, 1)[0]!.resolve();
          return;
        }
        await new Promise<void>((resolve) => listeners.add(resolve));
      }
    },
  };
}

function dependencies(
  members: FilmSeriesMembers,
  sleep: FilmSeriesBackfillDeps["sleep"],
  overrides: Partial<FilmSeriesBackfillDeps> = {},
): FilmSeriesBackfillDeps {
  return {
    members,
    candidates: () => [3, 2, 1, 3],
    apiKey: () => "test-key",
    busy: () => false,
    lookup: async (tmdbId) => ({ status: "found", collectionId: tmdbId * 10 }),
    now: () => 1_000,
    sleep,
    ...overrides,
  };
}

test("only due films are asked in id order, and found and none are recorded", async (t) => {
  const members = new FilmSeriesMembers();
  await members.record(2, 20, 1_000);
  const requests: number[] = [];
  const sleeper = onePassSleeper();
  const backfill = new FilmSeriesBackfill(dependencies(members, sleeper.sleep, {
    lookup: async (tmdbId) => {
      requests.push(tmdbId);
      return tmdbId === 1 ? { status: "found", collectionId: 314 } : { status: "none" };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  t.after(() => backfill.stop());

  backfill.start();
  await sleeper.idleReached;

  assert.deepEqual(requests, [1, 3]);
  assert.deepEqual(members.get(1), { seriesId: 314, checkedAt: 1_000 });
  assert.deepEqual(members.get(3), { seriesId: null, checkedAt: 1_000 });
  assert.deepEqual(sleeper.calls, [PAUSE_MS, PAUSE_MS, IDLE_MS]);
});

test("a restart keeps films checked within ninety days out of the next pass", async (t: TestContext) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "film-series-backfill-"));
  let database: AppDatabase = await openAppDatabase({ dataDir });
  t.after(async () => {
    try {
      await database.close();
    } catch (error) {
      if (!(error instanceof StorageError) || error.code !== "broken") throw error;
    }
    await rm(dataDir, { recursive: true, force: true });
  });

  const firstMembers = new FilmSeriesMembers();
  firstMembers.attachDatabase(database);
  await firstMembers.load();
  const firstSleeper = onePassSleeper();
  const firstBackfill = new FilmSeriesBackfill(dependencies(firstMembers, firstSleeper.sleep, {
    candidates: () => [8],
    lookup: async () => ({ status: "found", collectionId: 80 }),
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  firstBackfill.start();
  await firstSleeper.idleReached;
  await firstBackfill.stop();
  await database.close();

  database = await openAppDatabase({ dataDir });
  const restartedMembers = new FilmSeriesMembers();
  restartedMembers.attachDatabase(database);
  await restartedMembers.load();
  const requests: number[] = [];
  const restartedSleeper = onePassSleeper();
  const restartedBackfill = new FilmSeriesBackfill(dependencies(restartedMembers, restartedSleeper.sleep, {
    candidates: () => [8],
    now: () => 2_000,
    lookup: async (tmdbId) => {
      requests.push(tmdbId);
      return { status: "found", collectionId: 80 };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  t.after(() => restartedBackfill.stop());

  restartedBackfill.start();
  await restartedSleeper.idleReached;

  assert.deepEqual(requests, []);
  assert.deepEqual(restartedMembers.get(8), { seriesId: 80, checkedAt: 1_000 });
});

test("a failed request writes nothing and the pass moves to the next film", async (t) => {
  const members = new FilmSeriesMembers();
  const requests: number[] = [];
  const sleeper = onePassSleeper();
  const backfill = new FilmSeriesBackfill(dependencies(members, sleeper.sleep, {
    candidates: () => [5, 6],
    lookup: async (tmdbId) => {
      requests.push(tmdbId);
      return tmdbId === 5 ? { status: "failed" } : { status: "none" };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  t.after(() => backfill.stop());

  backfill.start();
  await sleeper.idleReached;

  assert.deepEqual(requests, [5, 6]);
  assert.equal(members.get(5), undefined);
  assert.deepEqual(members.get(6), { seriesId: null, checkedAt: 1_000 });
});

test("a rate-limited film is retried after the requested wait", async (t) => {
  const members = new FilmSeriesMembers();
  const requests: number[] = [];
  const sleeper = onePassSleeper();
  const backfill = new FilmSeriesBackfill(dependencies(members, sleeper.sleep, {
    candidates: () => [4],
    lookup: async (tmdbId) => {
      requests.push(tmdbId);
      return requests.length === 1
        ? { status: "failed", retryAfterMs: 5_000 }
        : { status: "found", collectionId: 40 };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  t.after(() => backfill.stop());

  backfill.start();
  await sleeper.idleReached;

  assert.deepEqual(requests, [4, 4]);
  assert.deepEqual(sleeper.calls, [5_000, PAUSE_MS, IDLE_MS]);
  assert.deepEqual(members.get(4), { seriesId: 40, checkedAt: 1_000 });
});

test("a library scan that starts during a rate-limit wait holds back the retry until it ends", async (t) => {
  const members = new FilmSeriesMembers();
  const events: string[] = [];
  let scanning = false;
  const sleeper = onePassSleeper();
  const backfill = new FilmSeriesBackfill(dependencies(members, (ms, signal) => {
    events.push(`sleep ${ms}`);
    if (ms === 5_000) scanning = true;
    else if (ms === 30_000) scanning = false;
    return sleeper.sleep(ms, signal);
  }, {
    candidates: () => [4],
    busy: () => scanning,
    lookup: async (tmdbId) => {
      events.push(`request ${tmdbId}`);
      return events.length === 1
        ? { status: "failed", retryAfterMs: 5_000 }
        : { status: "found", collectionId: 40 };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS, busyMs: 30_000 });
  t.after(() => backfill.stop());

  backfill.start();
  await sleeper.idleReached;

  assert.deepEqual(events, ["request 4", "sleep 5000", "sleep 30000", "request 4", `sleep ${PAUSE_MS}`, `sleep ${IDLE_MS}`]);
});

test("a key removed during a pass stops the next request, and a replaced key is used at once", async (t) => {
  const members = new FilmSeriesMembers();
  let key: string | undefined = "old-key";
  const requests: string[] = [];
  const sleeper = onePassSleeper();
  const backfill = new FilmSeriesBackfill(dependencies(members, sleeper.sleep, {
    candidates: () => [1, 2, 3],
    apiKey: () => key,
    lookup: async (tmdbId, apiKey) => {
      requests.push(`${tmdbId} ${apiKey}`);
      key = tmdbId === 1 ? "new-key" : undefined;
      return { status: "none" };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  t.after(() => backfill.stop());

  backfill.start();
  await sleeper.idleReached;

  assert.deepEqual(requests, ["1 old-key", "2 new-key"]);
  assert.equal(members.get(3), undefined);
});

test("playback keeps the backfill from sending a request, checking again in long steps", async (t) => {
  const members = new FilmSeriesMembers();
  const sleeper = onePassSleeper();
  let busyChecks = 0;
  const requests: number[] = [];
  const backfill = new FilmSeriesBackfill(dependencies(members, sleeper.sleep, {
    candidates: () => [7],
    busy: () => {
      busyChecks += 1;
      return busyChecks <= 2;
    },
    lookup: async (tmdbId) => {
      requests.push(tmdbId);
      return { status: "none" };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS, busyMs: 30_000 });
  t.after(() => backfill.stop());

  backfill.start();
  await sleeper.idleReached;

  assert.deepEqual(requests, [7]);
  assert.deepEqual(sleeper.calls, [30_000, 30_000, PAUSE_MS, IDLE_MS]);
});

test("without an API key no request is made", async (t) => {
  const members = new FilmSeriesMembers();
  const sleeper = onePassSleeper();
  let candidateReads = 0;
  const backfill = new FilmSeriesBackfill(dependencies(members, sleeper.sleep, {
    apiKey: () => undefined,
    candidates: () => {
      candidateReads += 1;
      return [1];
    },
    lookup: async () => {
      throw new Error("lookup should not run");
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  t.after(() => backfill.stop());

  backfill.start();
  await sleeper.idleReached;

  assert.equal(candidateReads, 0);
});

test("stop during a sleep ends the loop", async () => {
  const members = new FilmSeriesMembers();
  const sleeper = manualSleeper();
  const requests: number[] = [];
  const backfill = new FilmSeriesBackfill(dependencies(members, sleeper.sleep, {
    candidates: () => [9],
    lookup: async (tmdbId) => {
      requests.push(tmdbId);
      return { status: "none" };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });

  backfill.start();
  await sleeper.next(PAUSE_MS);
  await backfill.stop();

  assert.deepEqual(requests, [9]);
});

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { FilmSeriesBackfill, type FilmSeriesBackfillDeps } from "./film-series-backfill.js";
import { FilmSeriesMembers } from "./film-series-members.js";
import { TitleFactsStore, type TitleFacts } from "./title-facts.js";
import {
  openAppDatabase,
  StorageError,
  type AppDatabase,
} from "./storage/app-database.js";

const IDLE_MS = 10_000;
const PAUSE_MS = 100;
const FACTS: TitleFacts = { genres: ["comedy"], runtime: 95 };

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
    facts: new TitleFactsStore(),
    candidates: () => [3, 2, 1, 3],
    seriesCandidates: () => [],
    apiKey: () => "test-key",
    busy: () => false,
    lookup: async (tmdbId) => ({ status: "found", collectionId: tmdbId * 10, facts: FACTS }),
    seriesLookup: async () => ({ status: "none" }),
    now: () => 1_000,
    sleep,
    ...overrides,
  };
}

test("only due films are asked in id order, and found and none are recorded", async (t) => {
  const members = new FilmSeriesMembers();
  const facts = new TitleFactsStore();
  await members.record(2, 20, 1_000);
  await facts.record("movie", 2, FACTS, 1_000);
  const requests: number[] = [];
  const sleeper = onePassSleeper();
  const backfill = new FilmSeriesBackfill(dependencies(members, sleeper.sleep, {
    facts,
    lookup: async (tmdbId) => {
      requests.push(tmdbId);
      return tmdbId === 1 ? { status: "found", collectionId: 314, facts: FACTS } : { status: "none", facts: FACTS };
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
  const firstFacts = new TitleFactsStore();
  firstMembers.attachDatabase(database);
  firstFacts.attachDatabase(database);
  await firstMembers.load();
  await firstFacts.load();
  const firstSleeper = onePassSleeper();
  const firstBackfill = new FilmSeriesBackfill(dependencies(firstMembers, firstSleeper.sleep, {
    facts: firstFacts,
    candidates: () => [8],
    lookup: async () => ({ status: "found", collectionId: 80, facts: FACTS }),
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  firstBackfill.start();
  await firstSleeper.idleReached;
  await firstBackfill.stop();
  await database.close();

  database = await openAppDatabase({ dataDir });
  const restartedMembers = new FilmSeriesMembers();
  const restartedFacts = new TitleFactsStore();
  restartedMembers.attachDatabase(database);
  restartedFacts.attachDatabase(database);
  await restartedMembers.load();
  await restartedFacts.load();
  const requests: number[] = [];
  const restartedSleeper = onePassSleeper();
  const restartedBackfill = new FilmSeriesBackfill(dependencies(restartedMembers, restartedSleeper.sleep, {
    facts: restartedFacts,
    candidates: () => [8],
    now: () => 2_000,
    lookup: async (tmdbId) => {
      requests.push(tmdbId);
      return { status: "found", collectionId: 80, facts: FACTS };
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
      return tmdbId === 5 ? { status: "failed" } : { status: "none", facts: FACTS };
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
        : { status: "found", collectionId: 40, facts: FACTS };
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
        : { status: "found", collectionId: 40, facts: FACTS };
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
      return { status: "none", facts: FACTS };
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
      return { status: "none", facts: FACTS };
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
      return { status: "none", facts: FACTS };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });

  backfill.start();
  await sleeper.next(PAUSE_MS);
  await backfill.stop();

  assert.deepEqual(requests, [9]);
});

test("a film due only for its facts is looked up once and records both answers", async (t) => {
  const members = new FilmSeriesMembers();
  await members.record(9, 90, 1_000);
  const facts = new TitleFactsStore();
  const sleeper = onePassSleeper();
  let requests = 0;
  const backfill = new FilmSeriesBackfill(dependencies(members, sleeper.sleep, {
    facts,
    candidates: () => [9],
    lookup: async () => {
      requests += 1;
      return { status: "found", collectionId: 90, facts: { genres: ["drama"], runtime: 110 } };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  t.after(() => backfill.stop());

  backfill.start();
  await sleeper.idleReached;

  assert.equal(requests, 1);
  assert.deepEqual(members.get(9), { seriesId: 90, checkedAt: 1_000 });
  assert.deepEqual(facts.get("movie", 9), { genres: ["drama"], runtime: 110 });
});

test("series facts are learned in the same pass after films", async (t) => {
  const members = new FilmSeriesMembers();
  const facts = new TitleFactsStore();
  const sleeper = onePassSleeper();
  const requests: number[] = [];
  const backfill = new FilmSeriesBackfill(dependencies(members, sleeper.sleep, {
    facts,
    candidates: () => [],
    seriesCandidates: () => [12, 12],
    seriesLookup: async (tmdbId) => {
      requests.push(tmdbId);
      return { status: "found", facts: { genres: ["scifiFantasy"], runtime: 48 } };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  t.after(() => backfill.stop());

  backfill.start();
  await sleeper.idleReached;

  assert.deepEqual(requests, [12]);
  assert.deepEqual(facts.get("series", 12), { genres: ["scifiFantasy"], runtime: 48 });
});

test("a rate-limited series is retried after the requested wait", async (t) => {
  const members = new FilmSeriesMembers();
  const facts = new TitleFactsStore();
  const sleeper = onePassSleeper();
  const requests: number[] = [];
  const backfill = new FilmSeriesBackfill(dependencies(members, sleeper.sleep, {
    facts,
    candidates: () => [],
    seriesCandidates: () => [13],
    seriesLookup: async (tmdbId) => {
      requests.push(tmdbId);
      return requests.length === 1
        ? { status: "failed", retryAfterMs: 5_000 }
        : { status: "found", facts: { genres: ["comedy"] } };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  t.after(() => backfill.stop());

  backfill.start();
  await sleeper.idleReached;

  assert.deepEqual(requests, [13, 13]);
  assert.deepEqual(sleeper.calls, [5_000, PAUSE_MS, IDLE_MS]);
  assert.deepEqual(facts.get("series", 13), { genres: ["comedy"] });
});

test("playback holds back series facts in long steps", async (t) => {
  const members = new FilmSeriesMembers();
  const facts = new TitleFactsStore();
  const sleeper = onePassSleeper();
  let busyChecks = 0;
  const requests: number[] = [];
  const backfill = new FilmSeriesBackfill(dependencies(members, sleeper.sleep, {
    facts,
    candidates: () => [],
    seriesCandidates: () => [14],
    busy: () => {
      busyChecks += 1;
      return busyChecks <= 2;
    },
    seriesLookup: async (tmdbId) => {
      requests.push(tmdbId);
      return { status: "none" };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS, busyMs: 30_000 });
  t.after(() => backfill.stop());

  backfill.start();
  await sleeper.idleReached;

  assert.deepEqual(requests, [14]);
  assert.deepEqual(sleeper.calls, [30_000, 30_000, PAUSE_MS, IDLE_MS]);
  assert.deepEqual(facts.get("series", 14), { genres: [] });
});

test("a lookup that throws still waits the pause before the next title", async (t) => {
  const members = new FilmSeriesMembers();
  const requests: number[] = [];
  const sleeper = onePassSleeper();
  const backfill = new FilmSeriesBackfill(dependencies(members, sleeper.sleep, {
    candidates: () => [1, 2],
    seriesCandidates: () => [7, 8],
    lookup: async (tmdbId) => { requests.push(tmdbId); throw new Error("network down"); },
    seriesLookup: async (tmdbId) => { requests.push(tmdbId); throw new Error("network down"); },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  t.after(() => backfill.stop());

  backfill.start();
  await sleeper.idleReached;

  assert.deepEqual(requests, [1, 2, 7, 8]);
  assert.deepEqual(sleeper.calls, [PAUSE_MS, PAUSE_MS, PAUSE_MS, PAUSE_MS, IDLE_MS]);
});

test("a key removed during the pass ends it at once", async (t) => {
  const members = new FilmSeriesMembers();
  const requests: number[] = [];
  let key: string | undefined = "test-key";
  const sleeper = onePassSleeper();
  const backfill = new FilmSeriesBackfill(dependencies(members, sleeper.sleep, {
    candidates: () => [1, 2, 3],
    apiKey: () => key,
    lookup: async (tmdbId) => { requests.push(tmdbId); key = undefined; return { status: "failed" }; },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  t.after(() => backfill.stop());

  backfill.start();
  await sleeper.idleReached;

  assert.deepEqual(requests, [1]);
});

test("a wake after a library scan starts the next pass without the six-hour wait", async (t) => {
  const members = new FilmSeriesMembers();
  const owned = [1];
  const requests: number[] = [];
  let idleCount = 0;
  const idles: Array<() => void> = [];
  const nextIdle = () => new Promise<void>((resolve) => idles.push(resolve));
  const firstIdle = nextIdle();
  const secondIdle = nextIdle();
  const backfill = new FilmSeriesBackfill(dependencies(members, (ms, signal) => {
    if (ms !== IDLE_MS) return Promise.resolve();
    idles[idleCount++]?.();
    return abortableSleep(signal);
  }, {
    candidates: () => owned,
    lookup: async (tmdbId) => {
      requests.push(tmdbId);
      return { status: "none", facts: FACTS };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  t.after(() => backfill.stop());

  backfill.start();
  await firstIdle;
  owned.push(7);
  backfill.wake();
  await secondIdle;

  assert.deepEqual(requests, [1, 7]);
});

test("a wake during a pass runs one more pass right after it", async (t) => {
  const members = new FilmSeriesMembers();
  const owned = [1];
  const requests: number[] = [];
  let backfill!: FilmSeriesBackfill;
  const idleCalls: number[] = [];
  let announceIdle!: () => void;
  const idleReached = new Promise<void>((resolve) => { announceIdle = resolve; });
  backfill = new FilmSeriesBackfill(dependencies(members, (ms, signal) => {
    if (ms !== IDLE_MS) return Promise.resolve();
    idleCalls.push(ms);
    announceIdle();
    return abortableSleep(signal);
  }, {
    candidates: () => owned,
    lookup: async (tmdbId) => {
      requests.push(tmdbId);
      if (tmdbId === 1) {
        owned.push(7);
        backfill.wake();
      }
      return { status: "none", facts: FACTS };
    },
  }), { pauseMs: PAUSE_MS, idleMs: IDLE_MS });
  t.after(() => backfill.stop());

  backfill.start();
  await idleReached;

  assert.deepEqual(requests, [1, 7], "the second pass ran before any idle wait");
  assert.equal(idleCalls.length, 1);
});

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { Follow, FollowEpisode } from "../follows.js";
import { openAppDatabase, type AppDatabase, type Statement } from "../storage/app-database.js";
import { createFollowNotifier } from "./follow-events.js";
import { NotificationStore } from "./store.js";
import { defaultPrefs, type NotificationRecipient } from "./types.js";

const OWNER = "usr_owner";
const CHILD = "usr_child";
const NOW = Date.parse("2026-11-30T12:00:00.000Z");

interface Counts {
  run: number;
  batch: number;
}

interface Fixture {
  database: AppDatabase;
  store: NotificationStore;
  notifier: ReturnType<typeof createFollowNotifier>;
  counts: Counts;
  setNow(value: number): void;
}

async function fixture(
  t: TestContext,
  options: {
    users?: NotificationRecipient[];
    destinations?: boolean;
  } = {},
): Promise<Fixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "follow-events-"));
  const raw = await openAppDatabase({ dataDir: dir });
  const users = options.users ?? [{ id: OWNER, role: "user" }];
  let now = NOW;
  let sequence = 0;
  const counts: Counts = { run: 0, batch: 0 };
  const database = new Proxy(raw, {
    get(target, property) {
      if (property === "run") {
        return (...args: Parameters<AppDatabase["run"]>) => {
          counts.run += 1;
          return target.run(...args);
        };
      }
      if (property === "batch") {
        return (...args: Parameters<AppDatabase["batch"]>) => {
          counts.batch += 1;
          return target.batch(...args);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  t.after(async () => {
    await raw.close();
    await rm(dir, { recursive: true, force: true });
  });
  if (options.destinations !== false) {
    await raw.run(
      "INSERT INTO notification_destinations (id, owner, kind, detail, disabled_reason, created_at) VALUES ('dest', ?, 'ntfy', 'titles', NULL, ?)",
      [users[0]!.id, new Date(NOW).toISOString()],
    );
  }
  const store = new NotificationStore({
    database,
    users: () => users,
    now: () => now,
    timeZone: () => "UTC",
    newId: () => `generated-${++sequence}`,
  });
  await store.load();
  counts.run = 0;
  counts.batch = 0;
  return {
    database,
    store,
    notifier: createFollowNotifier({ store, users: () => users }),
    counts,
    setNow(value) {
      now = value;
    },
  };
}

const episodeOf = (
  key: string,
  number: number,
  released: string,
  title?: string,
): FollowEpisode => ({
  key,
  videoId: `video-${key}`,
  season: 1,
  episode: number,
  ...(title ? { title } : {}),
  released,
  firstSeenAt: "2026-11-20T00:00:00.000Z",
});

const followOf = (episodes: FollowEpisode[], over: Partial<Follow> = {}): Follow => ({
  id: "follow-1",
  ownerUserId: OWNER,
  type: "series",
  metaId: "tt123",
  name: "Example Show",
  addonKey: "addon-key",
  createdAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
  enabled: true,
  revision: 1,
  nextCheckAt: "2026-12-01T00:00:00.000Z",
  failures: 0,
  episodes: Object.fromEntries(episodes.map((episode) => [episode.key, episode])),
  ...over,
});

async function commit(database: AppDatabase, statements: Statement[]): Promise<void> {
  if (statements.length) await database.batch(statements);
}

test("released stages each episode after releaseSince and reports exactly those keys", async (t) => {
  const { database, store, notifier, setNow } = await fixture(t);
  await store.markReleaseWanted(OWNER);
  setNow(NOW + 60 * 60_000);
  const before = episodeOf("1:1", 1, "2026-11-30T11:30:00.000Z", "Before");
  const after = episodeOf("1:2", 2, "2026-11-30T12:30:01.000Z", "After");
  const follow = followOf([before, after]);

  const staged = notifier.released(follow, [before, after]);
  assert.deepEqual(staged.announced, ["1:2"]);
  await commit(database, staged.statements);

  const rows = await database.all<{ kind: string; subject: string; dedupe_key: string }>(
    "SELECT kind, subject, dedupe_key FROM notification_events ORDER BY dedupe_key",
  );
  assert.deepEqual(rows, [{
    kind: "episode.released",
    subject: JSON.stringify({
      followId: follow.id,
      episodeKey: "1:2",
      addonKey: "addon-key",
      type: "series",
      metaId: "tt123",
      name: "Example Show",
      season: 1,
      episode: 2,
      title: "After",
      released: "2026-11-30T12:30:01.000Z",
    }),
    dedupe_key: "released:follow-1:1:2",
  }]);
});

test("released stays silent without releaseSince or for releases at or before it", async (t) => {
  const { database, store, notifier, setNow } = await fixture(t);
  const episode = episodeOf("1:1", 1, "2026-11-30T11:30:00.000Z");
  const follow = followOf([episode]);
  const silent = notifier.released(follow, [episode]);
  assert.deepEqual(silent.statements, []);
  assert.deepEqual(silent.announced, []);

  await store.markReleaseWanted(OWNER);
  setNow(NOW + 60 * 60_000);
  assert.deepEqual(notifier.released(follow, [episode]).announced, []);
  assert.deepEqual(await database.all("SELECT id FROM notification_events"), []);
});

test("a child follow owner produces no release event", async (t) => {
  const users: NotificationRecipient[] = [{ id: CHILD, role: "user", child: true }];
  const { database, store, notifier, setNow } = await fixture(t, { users });
  const episode = episodeOf("1:1", 1, "2026-11-30T12:30:00.000Z");
  const follow = followOf([episode], { ownerUserId: CHILD });
  await store.markReleaseWanted(CHILD);
  setNow(NOW + 60 * 60_000);

  const staged = notifier.released(follow, [episode]);
  assert.deepEqual(staged.announced, []);
  assert.deepEqual(staged.statements, []);
  assert.deepEqual(await database.all("SELECT id FROM notification_events"), []);
});

test("attention records the episode detail and its dedupe key once", async (t) => {
  const { database, notifier, setNow } = await fixture(t);
  setNow(NOW + 60_000);
  const episode = episodeOf("1:2", 2, "2026-11-30T12:30:00.000Z", "Second");
  const follow = followOf([episode]);

  const first = notifier.attention(follow, "attention:follow-1:1:2:1", {
    episodeKey: episode.key,
    reasonKey: "err.sourceProviderScopeUnavailable",
  });
  await commit(database, first.statements);
  const second = notifier.attention(follow, "attention:follow-1:1:2:1", {
    episodeKey: episode.key,
    reasonKey: "err.sourceProviderScopeUnavailable",
  });
  await commit(database, second.statements);

  const rows = await database.all<{ kind: string; subject: string; dedupe_key: string }>(
    "SELECT kind, subject, dedupe_key FROM notification_events",
  );
  assert.deepEqual(rows, [{
    kind: "follow.attention",
    subject: JSON.stringify({
      followId: follow.id,
      addonKey: "addon-key",
      type: "series",
      metaId: "tt123",
      name: "Example Show",
      episodeKey: "1:2",
      season: 1,
      episode: 2,
      title: "Second",
      reasonKey: "err.sourceProviderScopeUnavailable",
    }),
    dedupe_key: "attention:follow-1:1:2:1",
  }]);
});

test("savePrefs starts releaseSince only on false to true", async (t) => {
  const { store, counts, setNow } = await fixture(t);
  const prefs = defaultPrefs(false);
  prefs.events["episode.released"] = false;
  await store.savePrefs(OWNER, prefs);
  assert.equal(store.releaseSince(OWNER), undefined);
  assert.equal("releaseSince" in store.prefsFor(OWNER), false);

  setNow(NOW + 60_000);
  prefs.events["episode.released"] = true;
  await store.savePrefs(OWNER, prefs);
  assert.equal(store.releaseSince(OWNER), "2026-11-30T12:01:00.000Z");
  const writes = counts.run;
  const since = store.releaseSince(OWNER);

  setNow(NOW + 120_000);
  await store.savePrefs(OWNER, prefs);
  assert.equal(counts.run, writes);
  assert.equal(store.releaseSince(OWNER), since);
  assert.equal("releaseSince" in store.prefsFor(OWNER), false);
});

test("markReleaseWanted moves releaseSince to now, writes only on a change, and is kept out of prefsFor", async (t) => {
  const { store, counts } = await fixture(t);
  await store.markReleaseWanted(OWNER);
  assert.equal(counts.run, 1);
  assert.equal(store.releaseSince(OWNER), "2026-11-30T12:00:00.000Z");
  assert.deepEqual(store.prefsFor(OWNER), defaultPrefs(false));

  await store.markReleaseWanted(OWNER);
  assert.equal(counts.run, 1);
  assert.equal(store.releaseSince(OWNER), "2026-11-30T12:00:00.000Z");
});

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { DownloadSelection } from "./downloads.js";
import {
  FollowService,
  FollowStore,
  type EpisodeDownload,
  type Follow,
  type FollowAutoDownload,
  type FollowDeps,
  type FollowEpisode,
  type FollowJob,
  type FollowNotificationHook,
  type FollowQueue,
} from "./follows.js";
import { createFollowNotifier } from "./notifications/follow-events.js";
import { NotificationStore } from "./notifications/store.js";
import { defaultPrefs } from "./notifications/types.js";
import { openAppDatabase, type AppDatabase, type Statement } from "./storage/app-database.js";

const OWNER = "usr_owner";
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const FOLLOW_CREATED = Date.parse("2026-12-01T09:00:00.000Z");

interface FollowFixture {
  dir: string;
  database: AppDatabase;
  store: FollowStore;
  batches: Statement[][];
  failNextBatch(): void;
}

async function fixture(t: TestContext): Promise<FollowFixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "follows-notifications-"));
  const raw = await openAppDatabase({ dataDir: dir });
  const batches: Statement[][] = [];
  let failNext = false;
  const database = new Proxy(raw, {
    get(target, property) {
      if (property === "batch") {
        return async (statements: Statement[]) => {
          batches.push(statements);
          if (failNext) {
            failNext = false;
            throw new Error("database write failed");
          }
          return await target.batch(statements);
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
  const store = new FollowStore(dir);
  store.attachDatabase(database);
  await store.load();
  return {
    dir,
    database,
    store,
    batches,
    failNextBatch() {
      failNext = true;
    },
  };
}

const selection = (): DownloadSelection => ({
  addonKeys: ["addon"],
  sourceStrategy: "priority",
  audioLanguage: "en",
  audioMode: "listed",
  subtitleMode: "off",
  targetSettings: { subfolder: "", layout: "structured" },
});

const autoDownload = (): FollowAutoDownload => ({
  enabledAt: new Date(FOLLOW_CREATED).toISOString(),
  startMode: "new",
  selection: selection(),
});

const fakeQueue = (): FollowQueue => {
  const jobs: FollowJob[] = [];
  return {
    async addPending(_title, source, _media, _owner, follow) {
      const job = { id: `job-${jobs.length + 1}`, status: "queued", follow, source: { type: source.type, videoId: source.videoId } };
      jobs.push(job);
      return { outcome: "queued", job };
    },
    findActiveEpisode: () => undefined,
    async adopt() {},
    followJobs: () => jobs,
    get: (id) => jobs.find((job) => job.id === id),
    async retry(id) {
      const job = jobs.find((candidate) => candidate.id === id);
      if (job) job.status = "queued";
    },
    async remove(id) {
      const index = jobs.findIndex((job) => job.id === id);
      if (index >= 0) jobs.splice(index, 1);
    },
  };
};

const recordingHook = (announce = true) => {
  const releasedCalls: Array<{ followId: string; keys: string[] }> = [];
  const attentionCalls: Array<{ dedupeKey: string; episodeKey?: string; reasonKey: string }> = [];
  let sequence = 0;
  const hook: FollowNotificationHook = {
    released(follow, episodes) {
      releasedCalls.push({ followId: follow.id, keys: episodes.map((episode) => episode.key) });
      if (!announce) return { statements: [], announced: [], committed() {} };
      return {
        statements: episodes.map((episode) => ({
          sql: "INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)",
          params: [`released.${++sequence}.${follow.id}.${episode.key}`, "event"],
        })),
        announced: episodes.map((episode) => episode.key),
        committed() {},
      };
    },
    attention(follow, dedupeKey, detail) {
      attentionCalls.push({ dedupeKey, ...detail });
      return {
        statements: [{
          sql: "INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)",
          params: [`attention.${++sequence}.${follow.id}`, dedupeKey],
        }],
        committed() {},
      };
    },
  };
  return { hook, releasedCalls, attentionCalls };
};

const episode = (number: number, released?: string, over: Partial<FollowEpisode> = {}): FollowEpisode => ({
  key: `1:${number}`,
  videoId: `video-${number}`,
  season: 1,
  episode: number,
  firstSeenAt: new Date(FOLLOW_CREATED - 60_000).toISOString(),
  ...(released ? { released } : {}),
  ...over,
});

interface ServiceOptions extends Omit<Partial<FollowDeps>, "mayDownload" | "watched"> {
  hook?: FollowNotificationHook;
  mayDownload?: boolean;
  watched?: FollowDeps["watched"];
}

const serviceFor = (store: FollowStore, options: ServiceOptions = {}): FollowService => {
  const { hook, mayDownload, watched, ...overrides } = options;
  return new FollowService({
    store,
    now: () => NOW,
    owner: () => ({ id: OWNER, role: "user" }),
    meta: async () => null,
    queue: fakeQueue(),
    mayDownload: () => mayDownload ?? true,
    watched,
    notifications: hook,
    ...overrides,
  });
};

async function seedFollow(
  store: FollowStore,
  episodes: FollowEpisode[],
  options: { createdAt?: number; enabled?: boolean; auto?: FollowAutoDownload } = {},
): Promise<Follow> {
  const follow = await store.create({
    ownerUserId: OWNER,
    type: "series",
    metaId: "tt1",
    name: "Example Show",
    addonKey: "addon-key",
  }, options.createdAt ?? FOLLOW_CREATED);
  await store.recordCheck(follow.id, { episodes, now: NOW });
  if (options.enabled === false || options.auto) {
    await store.update(follow.id, (current) => {
      if (options.enabled === false) current.enabled = false;
      if (options.auto) current.autoDownload = options.auto;
    });
  }
  return store.get(follow.id)!;
}

const released = (minutesBeforeNow: number): string =>
  new Date(NOW - minutesBeforeNow * 60_000).toISOString();

test("a release is announced once and an idle second tick writes nothing", async (t) => {
  const app = await fixture(t);
  const recording = recordingHook();
  const follow = await seedFollow(app.store, [episode(1, released(60))]);
  const service = serviceFor(app.store, { hook: recording.hook });
  app.batches.length = 0;

  await service.tick();
  assert.deepEqual(recording.releasedCalls, [{ followId: follow.id, keys: ["1:1"] }]);
  assert.equal(app.store.get(follow.id)?.episodes["1:1"]?.releaseNotified, true);
  assert.equal(app.batches.length, 1);

  await service.tick();
  assert.deepEqual(recording.releasedCalls, [{ followId: follow.id, keys: ["1:1"] }]);
  assert.equal(app.batches.length, 1);
});

test("the sweep ignores old, pre-follow, uncertain, ambiguous, watched and disabled releases", async (t) => {
  const app = await fixture(t);
  const recording = recordingHook();
  const appDay = 24 * 60 * 60_000;
  await seedFollow(app.store, [
    episode(1, new Date(NOW - 8 * appDay).toISOString()),
    episode(2, new Date(FOLLOW_CREATED - 1).toISOString()),
    episode(3, released(60), { dateUncertain: true }),
    episode(4, released(60), { ambiguous: true }),
    episode(5, released(60)),
  ]);
  await seedFollow(app.store, [episode(6, released(60))], { enabled: false });
  const service = serviceFor(app.store, {
    hook: recording.hook,
    watched: () => ({ season: 1, episode: 5 }),
  });
  app.batches.length = 0;

  await service.tick();
  assert.deepEqual(recording.releasedCalls, []);
  assert.equal(app.batches.length, 0);
});

test("an earlier episode found later is announced without losing another episode's flag", async (t) => {
  const app = await fixture(t);
  const recording = recordingHook();
  const later = episode(2, released(60));
  const earlier = episode(1, released(120));
  const follow = await seedFollow(app.store, [later]);
  const service = serviceFor(app.store, { hook: recording.hook });

  await service.tick();
  assert.deepEqual(recording.releasedCalls.at(-1)?.keys, ["1:2"]);
  await app.store.recordCheck(follow.id, { episodes: [later, earlier], now: NOW });
  assert.equal(app.store.get(follow.id)?.episodes["1:2"]?.releaseNotified, true);

  await service.tick();
  assert.deepEqual(recording.releasedCalls.at(-1)?.keys, ["1:1"]);
  assert.equal(app.store.get(follow.id)?.episodes["1:2"]?.releaseNotified, true);
  assert.equal(app.store.get(follow.id)?.episodes["1:1"]?.releaseNotified, true);
});

test("a hook that announces nothing causes no follow write", async (t) => {
  const app = await fixture(t);
  const recording = recordingHook(false);
  const follow = await seedFollow(app.store, [episode(1, released(60))]);
  const service = serviceFor(app.store, { hook: recording.hook });
  app.batches.length = 0;

  await service.tick();
  assert.equal(recording.releasedCalls.length, 1);
  assert.equal(app.batches.length, 0);
  assert.equal(app.store.get(follow.id)?.episodes["1:1"]?.releaseNotified, undefined);
});

test("a failed release batch reverts the flag and retries on the next tick", async (t) => {
  const app = await fixture(t);
  const recording = recordingHook();
  const follow = await seedFollow(app.store, [episode(1, released(60))]);
  const service = serviceFor(app.store, { hook: recording.hook });
  app.failNextBatch();

  await service.tick();
  assert.equal(app.store.get(follow.id)?.episodes["1:1"]?.releaseNotified, undefined);
  assert.deepEqual(await app.database.all("SELECT key FROM meta WHERE key LIKE 'released.%'"), []);

  await service.tick();
  assert.equal(recording.releasedCalls.length, 2);
  assert.equal(app.store.get(follow.id)?.episodes["1:1"]?.releaseNotified, true);
  assert.equal((await app.database.all("SELECT key FROM meta WHERE key LIKE 'released.%'")).length, 1);
});

type NotificationInternals = {
  setDownload(followId: string, episodeKey: string, download: EpisodeDownload): Promise<void>;
  setWaiting(followId: string, episodeKey: string, download: EpisodeDownload, job: FollowJob, now: number): Promise<void>;
};

const waiting = (intent: string, attempts = 0): EpisodeDownload => ({
  state: "waiting",
  intent,
  generation: 1,
  attempts,
  updatedAt: "",
});

test("attention is raised on a qualifying transition, but not on excluded or repeated states", async (t) => {
  const app = await fixture(t);
  const recording = recordingHook();
  const follow = await seedFollow(app.store, [episode(1, released(60))]);
  const service = serviceFor(app.store, { hook: recording.hook });
  const internals = service as unknown as NotificationInternals;
  const intent = `${follow.id}:1:1:1`;

  await internals.setDownload(follow.id, "1:1", waiting(intent));
  await internals.setDownload(follow.id, "1:1", {
    ...waiting(intent),
    state: "attention",
    reasonKey: "err.sourceProviderScopeUnavailable",
  });
  assert.deepEqual(recording.attentionCalls, [{
    dedupeKey: `attention:${intent}`,
    episodeKey: "1:1",
    reasonKey: "err.sourceProviderScopeUnavailable",
  }]);

  await internals.setDownload(follow.id, "1:1", {
    ...waiting(intent),
    state: "attention",
    reasonKey: "err.sourceProviderScopeUnavailable",
  });
  assert.equal(recording.attentionCalls.length, 1);

  for (const reasonKey of ["err.followNoReleaseDate", "err.followEpisodeAmbiguous"]) {
    await internals.setDownload(follow.id, "1:1", waiting(intent));
    await internals.setDownload(follow.id, "1:1", { ...waiting(intent), state: "attention", reasonKey });
  }
  assert.equal(recording.attentionCalls.length, 1);
});

test("the third failed attempt raises attention and the fourth does not", async (t) => {
  const app = await fixture(t);
  const recording = recordingHook();
  const follow = await seedFollow(app.store, [episode(1, released(60))]);
  const service = serviceFor(app.store, { hook: recording.hook });
  const internals = service as unknown as NotificationInternals;
  const intent = `${follow.id}:1:1:1`;
  const job: FollowJob = { id: "job-1", status: "failed", errorKey: "err.sourceUnavailable" };

  await internals.setWaiting(follow.id, "1:1", waiting(intent, 2), job, NOW);
  assert.deepEqual(recording.attentionCalls, [{
    dedupeKey: `attempts:${intent}`,
    episodeKey: "1:1",
    reasonKey: "err.sourceUnavailable",
  }]);

  await internals.setWaiting(follow.id, "1:1", waiting(intent, 3), job, NOW);
  assert.equal(recording.attentionCalls.length, 1);
});

test("blocking an automatic download on its library raises attention once", async (t) => {
  const app = await fixture(t);
  const recording = recordingHook();
  const follow = await seedFollow(app.store, [episode(1, released(60))], { auto: autoDownload() });
  const service = serviceFor(app.store, { hook: recording.hook, mayDownload: false });

  await service.admit(follow.id);
  await service.admit(follow.id);
  assert.equal(recording.attentionCalls.length, 1);
  assert.match(recording.attentionCalls[0]!.dedupeKey, new RegExp(`^blocked:${follow.id}:`));
  assert.equal(recording.attentionCalls[0]!.reasonKey, "err.downloadLibraryNotAllowed");
  assert.equal(app.store.get(follow.id)?.autoDownload?.blockedKey, "err.downloadLibraryNotAllowed");
});

test("JSON follow storage never calls the notification hook", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "follows-notifications-json-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FollowStore(dir);
  await store.load();
  const recording = recordingHook();
  await seedFollow(store, [episode(1, released(60))]);
  const service = serviceFor(store, { hook: recording.hook });

  await service.tick();
  assert.deepEqual(recording.releasedCalls, []);
  assert.deepEqual(recording.attentionCalls, []);
});

test("the real follow notifier writes its event in the release-marker batch", async (t) => {
  const app = await fixture(t);
  await app.database.run(
    "INSERT INTO notification_destinations (id, owner, kind, detail, disabled_reason, created_at) VALUES ('dest', ?, 'ntfy', 'titles', NULL, ?)",
    [OWNER, new Date(NOW).toISOString()],
  );
  await app.database.run(
    "INSERT INTO notification_prefs (owner, data, updated_at) VALUES (?, ?, ?)",
    [OWNER, JSON.stringify({ ...defaultPrefs(false), releaseSince: new Date(NOW - 2 * 60 * 60_000).toISOString() }), new Date(NOW).toISOString()],
  );
  const notifications = new NotificationStore({
    database: app.database,
    users: () => [{ id: OWNER, role: "user" }],
    now: () => NOW,
    timeZone: () => "UTC",
  });
  await notifications.load();
  const hook = createFollowNotifier({
    store: notifications,
    users: () => [{ id: OWNER, role: "user" }],
  });
  const follow = await seedFollow(app.store, [episode(1, released(60))]);
  const service = serviceFor(app.store, { hook });
  app.batches.length = 0;

  await service.tick();
  assert.equal(app.batches.length, 1);
  assert.ok(app.batches[0]!.some((statement) => statement.sql.includes("notification_events")));
  assert.ok(app.batches[0]!.some((statement) => statement.sql.includes("INSERT INTO follows")));
  assert.deepEqual(await app.database.all<{ kind: string; dedupe_key: string }>(
    "SELECT kind, dedupe_key FROM notification_events",
  ), [{ kind: "episode.released", dedupe_key: `released:${follow.id}:1:1` }]);
  assert.equal(app.store.get(follow.id)?.episodes["1:1"]?.releaseNotified, true);
});

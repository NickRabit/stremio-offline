import assert from "node:assert/strict";
import test from "node:test";
import type { ListSource, ListStore, StoredList } from "../lists.js";
import type { Store, State } from "../store.js";
import { emptyUserData, type UserData } from "../users.js";
import type { TrackerConnect } from "./connect.js";
import { LifecycleGate } from "./lifecycle-gate.js";
import type { TrackerLinkStore } from "./link-store.js";
import { TrackerService } from "./service.js";
import type { TrackerSync } from "./sync.js";
import type { TraktClient } from "./trakt-client.js";
import type { OutboxEntry, TrackerLink, TrackerTokens } from "./types.js";
import type { TrackerWorker } from "./worker.js";

const USER = "usr_00000001";
const tokens: TrackerTokens = {
  accessToken: "access",
  refreshToken: "refresh",
  expiresAt: "2027-01-01T00:00:00.000Z",
};

const entry = (provider: OutboxEntry["provider"]): OutboxEntry => ({
  provider,
  kind: "movie",
  ids: { imdb: "tt1" },
  season: 0,
  episode: 0,
  watchedAt: "released",
  queuedAt: "2026-01-01T00:00:00.000Z",
});

function fixture(options: {
  linked?: boolean;
  me?: (accessToken: string) => Promise<{ slug: string; username: string }>;
  revoke?: (token: string) => Promise<void>;
  save?: () => Promise<void>;
  watchlistListId?: string;
  list?: StoredList;
} = {}) {
  let active = true;
  const data: UserData = {
    ...emptyUserData(),
    trackerOutbox: {
      trakt: entry("trakt"),
      other: { ...entry("trakt"), provider: "simkl" as OutboxEntry["provider"] },
    },
  };
  const state = {
    users: [],
    addons: [],
    settings: { traktClientId: "client-id-1234567890" },
    defaultsInstalled: true,
    userData: { [USER]: data },
  } as unknown as State;
  let storeUpdates = 0;
  const store = {
    users: () => [{ id: USER }],
    settings: () => state.settings,
    userData: (id: string) => state.userData?.[id] ?? emptyUserData(),
    update: async (mutate: (value: State) => unknown) => {
      storeUpdates += 1;
      const result = mutate(state);
      return result;
    },
  } as unknown as Store;
  const links = new Map<string, TrackerLink>();
  const vault = new Set<string>();
  if (options.linked !== false) {
    links.set("trakt", {
      userId: USER,
      provider: "trakt",
      serviceUserId: "old-slug",
      serviceUserName: "old",
      secretRef: "secret-old",
      expiresAt: tokens.expiresAt,
      state: "ok",
      linkedAt: "2026-01-01T00:00:00.000Z",
      ...(options.watchlistListId === undefined ? {} : { watchlistListId: options.watchlistListId }),
    });
    vault.add("secret-old");
  }
  const saved: Array<{ link: TrackerLink; tokens: TrackerTokens }> = [];
  let removeUserAttempts = 0;
  const linkStore = {
    enabled: () => true,
    userIds: () => (links.size ? [USER] : []),
    providers: () => [...links.keys()],
    link: (_userId: string, provider: "trakt") => links.get(provider),
    save: async (link: TrackerLink, value: TrackerTokens) => {
      await options.save?.();
      saved.push({ link: { ...link }, tokens: { ...value } });
      const stored = { ...link, secretRef: "secret-new" };
      links.set(link.provider, stored);
      vault.add(stored.secretRef);
    },
    tokens: async () => tokens,
    remove: async (_userId: string, provider: "trakt") => {
      const link = links.get(provider);
      links.delete(provider);
      if (link) vault.delete(link.secretRef);
    },
    removeUser: async () => {
      removeUserAttempts += 1;
      if (removeUserAttempts === 1 && options.linked === false) throw new Error("temporary local failure");
      for (const link of links.values()) vault.delete(link.secretRef);
      links.clear();
    },
  } as unknown as TrackerLinkStore;
  const revoked: string[] = [];
  const client = {
    me: options.me ?? (async () => ({ slug: "trakt-ada", username: "Ada" })),
    revoke: async (token: string) => {
      revoked.push(token);
      await options.revoke?.(token);
    },
  } as unknown as TraktClient;
  const gate = new LifecycleGate();
  let watchlistList = options.list ? structuredClone(options.list) : undefined;
  const watchlistItems = ["tt1", "tt2"];
  const listStore = {
    persistent: true,
    get: (listId: string) => watchlistList?.id === listId ? structuredClone(watchlistList) : undefined,
    ownedBy: (userId: string) => watchlistList && watchlistList.ownerId === userId ? [structuredClone(watchlistList)] : [],
    setSource: async (listId: string, source: ListSource | undefined) => {
      if (!watchlistList || watchlistList.id !== listId) return undefined;
      const { source: _source, ...rest } = watchlistList;
      watchlistList = { ...rest, ...(source === undefined ? {} : { source }) };
      return structuredClone(watchlistList);
    },
  } as unknown as ListStore;
  let cancelled = 0;
  const connect = { cancel: () => { cancelled += 1; } } as unknown as TrackerConnect;
  const worker = { couldNotSend: () => 2 } as unknown as TrackerWorker;
  let syncing = false;
  const sync = { running: () => syncing, lastCompletedAt: () => undefined } as unknown as TrackerSync;
  const service = new TrackerService({
    store,
    links: linkStore,
    secrets: { keyConfigured: () => true } as never,
    client,
    gate,
    worker,
    sync,
    connect,
    lists: listStore,
    accountActive: () => active,
  });
  return {
    service,
    data,
    links,
    list: () => watchlistList,
    items: () => [...watchlistItems],
    vault,
    saved,
    revoked,
    gate,
    attempts: () => removeUserAttempts,
    storeUpdates: () => storeUpdates,
    setActive(value: boolean) { active = value; },
    setSyncing(value: boolean) { syncing = value; },
    cancelled: () => cancelled,
  };
}

test("overview reports the stored sync and whether a sync is running", () => {
  const state = fixture();
  state.links.set("trakt", {
    ...state.links.get("trakt")!,
    sync: {
      at: "2026-01-02T00:00:00.000Z",
      imported: 7,
      skipped: 2,
    },
  });
  state.setSyncing(true);
  const overview = state.service.overview(USER);
  assert.deepEqual(overview.links[0], {
    provider: "trakt",
    serviceUserName: "old",
    state: "ok",
    linkedAt: "2026-01-01T00:00:00.000Z",
    pending: 1,
    couldNotSend: 2,
    lastSyncAt: "2026-01-02T00:00:00.000Z",
    imported: 7,
    skipped: 2,
    syncing: true,
  });
});

test("completeLink stores the slug, user name and tokens", async () => {
  const state = fixture();
  assert.equal(await state.service.completeLink(USER, tokens, new AbortController().signal), "Ada");
  assert.equal(state.saved.length, 1);
  assert.equal(state.saved[0]!.link.serviceUserId, "trakt-ada");
  assert.equal(state.saved[0]!.link.serviceUserName, "Ada");
  assert.equal(state.saved[0]!.link.state, "ok");
  assert.deepEqual(state.saved[0]!.tokens, tokens);
});

test("an account disabled during /users/me gets no link and its new token is revoked", async () => {
  const state = fixture({
    me: async () => {
      state.setActive(false);
      return { slug: "trakt-ada", username: "Ada" };
    },
  });
  await assert.rejects(state.service.completeLink(USER, tokens, new AbortController().signal));
  assert.equal(state.saved.length, 0);
  assert.deepEqual(state.revoked, ["access"]);
});

test("disconnect removes the link, vault entry and only that provider's outbox rows", async () => {
  const state = fixture();
  await state.service.disconnect(USER, "trakt");
  assert.deepEqual(state.revoked, ["access"]);
  assert.equal(state.links.size, 0);
  assert.deepEqual([...state.vault], []);
  assert.deepEqual(Object.keys(state.data.trackerOutbox ?? {}), ["other"]);
  assert.equal(state.cancelled(), 1);
});

test("disconnect unlinks the Trakt watchlist list and keeps its items", async () => {
  const state = fixture({
    watchlistListId: "lst_trakt_watchlist",
    list: {
      id: "lst_trakt_watchlist",
      ownerId: USER,
      name: "Trakt watchlist",
      sort: "manual",
      pinned: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      source: {
        kind: "trakt",
        id: 1,
        url: "https://trakt.tv/users/ada/watchlist",
      },
    },
  });
  const items = state.items();

  await state.service.disconnect(USER, "trakt");

  assert.equal(state.list()?.source, undefined);
  assert.deepEqual(state.items(), items);
  assert.equal(state.links.size, 0);
});

test("a failed revocation still removes the local link and rows", async () => {
  const state = fixture({ revoke: async () => { throw new Error("Trakt is down"); } });
  await state.service.disconnect(USER, "trakt");
  assert.equal(state.links.size, 0);
  assert.deepEqual([...state.vault], []);
  assert.deepEqual(Object.keys(state.data.trackerOutbox ?? {}), ["other"]);
});

test("disconnect waits for an in-flight send before it removes the link", async () => {
  const state = fixture();
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  let release!: () => void;
  const send = state.gate.run(USER, () => new Promise<void>((resolve) => {
    started();
    release = resolve;
  }));
  await entered;
  const disconnect = state.service.disconnect(USER, "trakt");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(state.links.size, 1);
  release();
  await send;
  await disconnect;
  assert.equal(state.links.size, 0);
  let sendsAfterDisconnect = 0;
  await state.gate.run(USER, async () => {
    if (state.links.has("trakt")) sendsAfterDisconnect += 1;
  });
  assert.equal(sendsAfterDisconnect, 0);
});

for (const change of ["disable", "child"] as const) {
  test(`forgetAccount removes a ${change} account's tracker data`, async () => {
    const state = fixture();
    await state.service.forgetAccount(USER);
    assert.equal(state.links.size, 0);
    assert.deepEqual([...state.vault], []);
    assert.equal(state.storeUpdates(), 1);
    assert.deepEqual(state.data.trackerOutbox, {});
    assert.equal(state.attempts(), 1);
  });
}

test("forgetAccount retries a failed local removal", async () => {
  const state = fixture({ linked: false });
  state.data.trackerOutbox = { trakt: entry("trakt") };
  const waits: number[] = [];
  const original = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: () => void, ms?: number) => {
    waits.push(ms ?? 0);
    queueMicrotask(callback);
    return {} as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  try {
    await state.service.forgetAccount(USER);
  } finally {
    globalThis.setTimeout = original;
  }
  assert.equal(state.attempts(), 2);
  assert.deepEqual(waits, [1_000]);
});

test("a token whose /users/me fails is revoked and never stored", async () => {
  const state = fixture({ me: async () => { throw new Error("trakt down"); } });
  await assert.rejects(state.service.completeLink(USER, tokens, new AbortController().signal));
  assert.equal(state.saved.length, 0);
  assert.deepEqual(state.revoked, ["access"]);
});

test("a link that cannot be stored gives its new token back", async () => {
  const state = fixture({ linked: false, save: async () => { throw new Error("disk full"); } });
  await assert.rejects(state.service.completeLink(USER, tokens, new AbortController().signal), /disk full/);
  assert.deepEqual(state.revoked, ["access"]);
  assert.equal(state.links.size, 0);
});

test("disconnect also stops a delivery that was still queued behind the running one", async () => {
  const state = fixture();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const running = state.gate.run(USER, () => new Promise<void>((resolve) => { release = resolve; entered(); }));
  await started;
  let queuedSawAbort: boolean | undefined;
  const queued = state.gate.run(USER, async (signal) => { queuedSawAbort = signal.aborted; });
  const disconnected = state.service.disconnect(USER, "trakt");
  release();
  await Promise.all([running, queued, disconnected]);
  assert.equal(queuedSawAbort, true);
  assert.equal(state.links.size, 0);
});

test("startup cleanup forgets the link of an account that may no longer hold one", async () => {
  const state = fixture();
  state.setActive(false);
  await state.service.reconcile();
  assert.deepEqual(state.revoked, ["access"]);
  assert.equal(state.links.size, 0);
  assert.deepEqual(Object.keys(state.data.trackerOutbox ?? {}), []);
});

test("startup cleanup drops queued entries whose link is gone and keeps the rest", async () => {
  const state = fixture();
  await state.service.reconcile();
  assert.deepEqual(state.revoked, []);
  assert.equal(state.links.size, 1);
  assert.deepEqual(Object.keys(state.data.trackerOutbox ?? {}), ["trakt"]);
});

const traktList = () => ({
  id: "lst_trakt_watchlist",
  ownerId: USER,
  name: "Trakt watchlist",
  sort: "manual" as const,
  pinned: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  source: { kind: "trakt" as const, id: 1 as const, url: "https://trakt.tv/users/old/watchlist" },
});

test("linking another Trakt account unlinks the previous account's watchlist list", async () => {
  const state = fixture({ watchlistListId: "lst_trakt_watchlist", list: traktList() });
  await state.service.completeLink(USER, tokens, new AbortController().signal);
  assert.equal(state.list()?.source, undefined);
});

test("an account that stops being an eligible adult has its Trakt list unlinked", async () => {
  const state = fixture({ watchlistListId: "lst_trakt_watchlist", list: traktList() });
  await state.service.forgetAccount(USER);
  assert.equal(state.list()?.source, undefined);
});

test("deleting an account does not unlink lists that are deleted with it", async () => {
  const state = fixture({ watchlistListId: "lst_trakt_watchlist", list: traktList() });
  await state.service.forgetAccount(USER, { listsGoToo: true });
  assert.equal(state.list()?.source?.kind, "trakt");
  assert.equal(state.links.size, 0);
});

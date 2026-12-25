import assert from "node:assert/strict";
import { test } from "node:test";
import {
  REMOTE_HISTORY_RETENTION_MS,
  carryMovedTitles,
  connectionScope,
  forgetRemovedHistory,
  historySweepPending,
  markRemovedHistory,
  purgeExpiredHistory,
  releaseGoneTitles,
  retainHistoryOnAttach,
  sweepRemoteHistory,
  type RemoteHistoryState,
} from "./media-server-retention.js";
import { remoteProgressKey, type MediaConnectionRecord, type RemoteLibraryRecord } from "./media-server-types.js";
import { emptyUserData, type UserData } from "./users.js";

const ADA = "usr_00000001";
const BOB = "usr_00000002";
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-06-01T00:00:00.000Z");

const connection = (over: Partial<MediaConnectionRecord> = {}): MediaConnectionRecord => ({
  id: `mconn_${"1".repeat(32)}`,
  provider: "jellyfin",
  name: "Home",
  baseUrl: "http://media.example",
  allowLan: false,
  allowLoopback: false,
  serverId: "server-1",
  accountId: "account-1",
  enabled: true,
  generation: 0,
  secretRef: `msecret_${"3".repeat(32)}`,
  addedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const library = (over: Partial<RemoteLibraryRecord> = {}): RemoteLibraryRecord => ({
  id: `rlib_${"2".repeat(32)}`,
  connectionId: connection().id,
  remoteId: "remote-1",
  name: "Films",
  type: "movie",
  enabled: true,
  order: 0,
  allowedUsers: [],
  showOnHome: true,
  showInContinueWatching: true,
  ...over,
});

/** One stored row, canonical by construction -- the key is derived from the identity the
 *  overrides leave behind -- unless a test breaks a field on purpose. */
const row = (over: Record<string, unknown> = {}): Record<string, unknown> => {
  const merged = {
    provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "m1",
    remoteLibraryId: "remote-1",
    type: "movie", name: "Alien", position: 10, duration: 100, favorite: false, watched: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
  const identity = merged as {
    provider: "jellyfin" | "emby" | "plex";
    serverId: string;
    accountId: string;
    itemId: string;
    libraryUuid?: string;
  };
  return {
    ...merged,
    key: over.key ?? remoteProgressKey({
      provider: identity.provider,
      serverId: identity.serverId,
      accountId: identity.accountId,
      itemId: identity.itemId,
      ...(identity.libraryUuid === undefined ? {} : { libraryNamespace: identity.libraryUuid }),
    }),
  };
};

const mount = (rows: Record<string, Record<string, unknown>>, over: Partial<RemoteHistoryState> = {}): RemoteHistoryState => ({
  users: [],
  userData: Object.fromEntries(Object.entries(rows).map(([id, remoteMedia]) => [id, { ...emptyUserData(), remoteMedia } as UserData])),
  mediaConnections: [connection()],
  remoteLibraries: [library()],
  ...over,
});

const rowsOf = (state: RemoteHistoryState, userId: string): Record<string, unknown> =>
  (state.userData?.[userId]?.remoteMedia ?? {}) as Record<string, unknown>;

test("a removal marks the stored history once and the 30 days run from the removal", () => {
  const state = mount({ [ADA]: { [row().key as string]: row() } }, { users: [] });
  const scope = connectionScope(connection());
  markRemovedHistory(state, scope, NOW, { connectionIds: [connection().id] });
  const stored = rowsOf(state, ADA)[row().key as string] as { orphanedAt?: string };
  assert.equal(stored.orphanedAt, new Date(NOW).toISOString());
  assert.equal(purgeExpiredHistory(state, NOW + REMOTE_HISTORY_RETENTION_MS - 1), false, "a day short of thirty is kept");
  // A second removal, a playback and a favourite all leave the running countdown alone.
  markRemovedHistory(state, scope, NOW + 10 * DAY, { connectionIds: [connection().id] });
  assert.equal((rowsOf(state, ADA)[row().key as string] as { orphanedAt?: string }).orphanedAt, new Date(NOW).toISOString(), "removing it again does not extend the thirty days");
  assert.equal(purgeExpiredHistory(state, NOW + REMOTE_HISTORY_RETENTION_MS), true, "the day it runs out, it goes");
  assert.deepEqual(rowsOf(state, ADA), {});
});

test("a disabled attachment and an outage both keep the history", () => {
  const state = mount({ [ADA]: { [row().key as string]: row() } }, {
    mediaConnections: [connection({ enabled: false })],
    remoteLibraries: [library({ enabled: false })],
  });
  markRemovedHistory(state, { provider: "jellyfin", serverId: "server-1", accountId: "account-1", remoteLibraryId: "remote-2" }, NOW, { libraryIds: [library().id] });
  assert.equal(sweepRemoteHistory(state, NOW), false, "nothing is detached and nothing has expired");
  assert.equal((rowsOf(state, ADA)[row().key as string] as { orphanedAt?: string }).orphanedAt, undefined);
  assert.equal(historySweepPending(state, NOW), false, "a sweep with nothing to do writes nothing");
});

test("the scope is the exact identity and upstream library, never a neighbour", () => {
  const otherAccount = row({ accountId: "account-2" });
  const otherServer = row({ serverId: "server-2" });
  const otherLibrary = row({ remoteLibraryId: "remote-2", itemId: "m2" });
  const mine = row();
  const state = mount({
    [ADA]: { [mine.key as string]: mine, [otherAccount.key as string]: otherAccount, [otherServer.key as string]: otherServer, [otherLibrary.key as string]: otherLibrary },
    [BOB]: { [mine.key as string]: mine },
  });
  // Removing one upstream library covers its own rows in every account and nothing else.
  markRemovedHistory(state, { provider: "jellyfin", serverId: "server-1", accountId: "account-1", remoteLibraryId: "remote-1" }, NOW, { libraryIds: [library().id] });
  assert.equal((rowsOf(state, ADA)[mine.key as string] as { orphanedAt?: string }).orphanedAt, new Date(NOW).toISOString());
  assert.equal((rowsOf(state, BOB)[mine.key as string] as { orphanedAt?: string }).orphanedAt, new Date(NOW).toISOString(), "every account's row goes with the library");
  for (const untouched of [otherAccount, otherServer, otherLibrary]) {
    assert.equal((rowsOf(state, ADA)[untouched.key as string] as { orphanedAt?: string }).orphanedAt, undefined, JSON.stringify(untouched));
  }
});

test("a reattachment inside the thirty days takes the history back without grants", () => {
  const state = mount({ [ADA]: { [row().key as string]: row() } });
  markRemovedHistory(state, { provider: "jellyfin", serverId: "server-1", accountId: "account-1", remoteLibraryId: "remote-1" }, NOW, { libraryIds: [library().id] });
  retainHistoryOnAttach(state, connectionScope(connection()), "remote-1");
  const stored = rowsOf(state, ADA)[row().key as string] as Record<string, unknown>;
  assert.equal("orphanedAt" in stored, false, "the countdown is gone");
  assert.equal(stored.position, 10, "and the row itself is untouched");
  assert.equal(sweepRemoteHistory(state, NOW + 40 * DAY), false, "an attached row is never marked again");
});

test("a namespaced row is canonical and only its own section attachment keeps it", () => {
  const uuidA = "11111111-1111-4111-8111-111111111111";
  const uuidB = "22222222-2222-4222-8222-222222222222";
  const plex = connection({ provider: "plex" });
  const namespaced = row({ provider: "plex", libraryUuid: uuidA });
  const state = mount(
    { [ADA]: { [namespaced.key as string]: namespaced } },
    { mediaConnections: [plex], remoteLibraries: [library({ remoteUuid: uuidB })] },
  );

  assert.equal(sweepRemoteHistory(state, NOW), true);
  assert.equal((rowsOf(state, ADA)[namespaced.key as string] as { orphanedAt?: string }).orphanedAt, new Date(NOW).toISOString());
  retainHistoryOnAttach(state, connectionScope(plex), "remote-1", uuidB);
  assert.equal((rowsOf(state, ADA)[namespaced.key as string] as { orphanedAt?: string }).orphanedAt, new Date(NOW).toISOString());
  retainHistoryOnAttach(state, connectionScope(plex), "remote-1", uuidA);
  assert.equal("orphanedAt" in (rowsOf(state, ADA)[namespaced.key as string] as Record<string, unknown>), false);
});

test("history that ran out is gone for good, and a sweep never restarts a countdown", () => {
  const state = mount({ [ADA]: { [row().key as string]: row() } });
  markRemovedHistory(state, { provider: "jellyfin", serverId: "server-1", accountId: "account-1", remoteLibraryId: "remote-1" }, NOW, { libraryIds: [library().id] });
  assert.equal(sweepRemoteHistory(state, NOW + REMOTE_HISTORY_RETENTION_MS), true);
  assert.deepEqual(rowsOf(state, ADA), {});
  markRemovedHistory(state, { provider: "jellyfin", serverId: "server-1", accountId: "account-1", remoteLibraryId: "remote-1" }, NOW + 40 * DAY);
  assert.deepEqual(rowsOf(state, ADA), {}, "a forgotten row is never recovered");
});

test("forget deletes the rows of every account for the scope at once", () => {
  const mine = row();
  const state = mount({ [ADA]: { [mine.key as string]: mine }, [BOB]: { [mine.key as string]: mine } });
  forgetRemovedHistory(state, connectionScope(connection()));
  assert.deepEqual(rowsOf(state, ADA), {});
  assert.deepEqual(rowsOf(state, BOB), {});
});

test("a malformed row is never marked, recovered or purged", () => {
  const wrongKey = row({ key: `remote:${"0".repeat(64)}` });
  const badProvider = row({ provider: "future" });
  const shortItem = row({ itemId: "" });
  const notARecord = "nonsense";
  const state = mount({
    [ADA]: {
      [wrongKey.key as string]: wrongKey,
      [badProvider.key as string]: badProvider,
      [shortItem.key as string]: shortItem,
      nonsense: notARecord,
    },
  });
  const before = JSON.stringify(rowsOf(state, ADA));
  markRemovedHistory(state, connectionScope(connection()), NOW);
  forgetRemovedHistory(state, connectionScope(connection()));
  assert.equal(JSON.stringify(rowsOf(state, ADA)), before, "a row that does not name itself is left exactly as it was");
  assert.equal(Object.keys(rowsOf(state, ADA)).length, 4, "a malformed row never stands in for another identity");
  assert.equal(historySweepPending(state, NOW + 400 * DAY), false, "and it never starts a countdown");
});

test("maintenance removes expired known history and leaves an unknown provider row untouched", () => {
  const expiredAt = new Date(NOW - REMOTE_HISTORY_RETENTION_MS - DAY).toISOString();
  const unknown = row({ provider: "future", orphanedAt: expiredAt });
  const expired = row({ itemId: "m2", orphanedAt: expiredAt });
  const state = mount({
    [ADA]: {
      [unknown.key as string]: unknown,
      [expired.key as string]: expired,
    },
  });
  const original = structuredClone(unknown);

  assert.equal(sweepRemoteHistory(state, NOW), true);
  assert.equal((rowsOf(state, ADA)[expired.key as string]), undefined, "known expired history is purged");
  assert.deepEqual(rowsOf(state, ADA)[unknown.key as string], original);
  assert.equal(sweepRemoteHistory(state, NOW + 400 * DAY), false, "the unknown row never enters a later sweep");
});

test("a startup sweep starts the countdown for detached legacy rows and then goes quiet", () => {
  const detached = row({ itemId: "m9", remoteLibraryId: "remote-gone" });
  const state = mount({ [ADA]: { [detached.key as string]: detached } }, { remoteLibraries: [] });
  assert.equal(historySweepPending(state, NOW), true);
  assert.equal(sweepRemoteHistory(state, NOW), true);
  assert.equal((rowsOf(state, ADA)[detached.key as string] as { orphanedAt?: string }).orphanedAt, new Date(NOW).toISOString());
  assert.equal(sweepRemoteHistory(state, NOW + DAY), false, "the next minute has nothing to do");
  assert.equal(historySweepPending(state, NOW + DAY), false);
  assert.equal(sweepRemoteHistory(state, NOW + REMOTE_HISTORY_RETENTION_MS), true, "and the detached row runs out thirty days after it was first seen");
  assert.deepEqual(rowsOf(state, ADA), {});
});

test("a title deleted from its server leaves only what was watched, under a key nothing lists", () => {
  const film = row({ watched: true, favorite: true, position: 0 });
  const started = row({ itemId: "m2", position: 40 });
  const episode = row({ itemId: "e1", type: "episode", series: { id: "show", season: 1, episode: 1 }, watched: true });
  const kept = row({ itemId: "m3", favorite: true });
  const elsewhere = row({ serverId: "server-2", watched: true });
  const all = Object.fromEntries([film, started, episode, kept, elsewhere].map((entry) => [entry.key as string, entry]));
  const state = mount({ [ADA]: { ...all }, [BOB]: { [started.key as string]: started } });
  const gone = { provider: "jellyfin", serverId: "server-1", itemIds: new Set(["m1", "m2", "show"]) };
  assert.equal(releaseGoneTitles(state, gone, NOW), true);
  assert.deepEqual(rowsOf(state, BOB), {});
  const rows = rowsOf(state, ADA) as Record<string, Record<string, unknown>>;
  for (const entry of [film, started, episode]) assert.equal(rows[entry.key as string], undefined);
  assert.ok(rows[kept.key as string]);
  assert.ok(rows[elsewhere.key as string]);
  const history = rows[`${film.key as string}:gone:${NOW}`]!;
  assert.deepEqual([history.watched, history.favorite, history.position], [true, false, 0]);
  assert.equal(releaseGoneTitles(state, gone, NOW + 1), false, "a second delete under the same id finds nothing");

  markRemovedHistory(state, connectionScope(connection()), NOW, { connectionIds: [connection().id] });
  assert.equal(purgeExpiredHistory(state, NOW + REMOTE_HISTORY_RETENTION_MS), true);
  assert.deepEqual(Object.keys(rowsOf(state, ADA)), [elsewhere.key], "it goes with the rest of the server's history");
});

test("the records of a moved title follow it to its new id, for every account of the server", () => {
  const key = (itemId: string, accountId = "account-1") => remoteProgressKey({ provider: "jellyfin", serverId: "server-1", accountId, itemId });
  const at = { remoteLibraryId: "remote-2", sources: new Map([["v1", "w1"]]) };
  const items = new Map([["m1", { ...at, id: "n1" }], ["e1", { ...at, id: "f1", seriesId: "show2" }], ["show", { ...at, id: "show2" }]]);
  const film = row({ favorite: true, position: 40, mediaSourceId: "v1", unsent: { favorite: "2026-01-01T00:00:00.000Z" } });
  const episode = row({ itemId: "e1", type: "episode", series: { id: "show", name: "Show", season: 1, episode: 1 }, watched: true, mediaSourceId: "gone" });
  const kept = row({ itemId: "m3" });
  const elsewhere = row({ serverId: "server-2" });
  const all = Object.fromEntries([film, episode, kept, elsewhere].map((entry) => [entry.key as string, entry]));
  const other = row({ accountId: "account-2", watched: true });
  const state = mount({ [ADA]: { ...all }, [BOB]: { [other.key as string]: other } });
  state.userData![ADA]!.ratings = {
    [`movie:${key("m1")}`]: { value: 8, updatedAt: "2026-01-01T00:00:00.000Z", ids: [key("m1")] },
    "movie:tt1": { value: 5, updatedAt: "2026-01-01T00:00:00.000Z", ids: ["tt1", key("m3")] },
  };
  assert.equal(carryMovedTitles(state, { provider: "jellyfin", serverId: "server-1", items }), true);
  const rows = rowsOf(state, ADA) as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(rows).sort(), [key("n1"), key("f1"), kept.key, elsewhere.key].sort());
  assert.deepEqual(rows[key("n1")], { ...film, key: key("n1"), itemId: "n1", remoteLibraryId: "remote-2", mediaSourceId: "w1" });
  assert.deepEqual([rows[key("f1")]!.series, rows[key("f1")]!.watched, rows[key("f1")]!.mediaSourceId], [{ id: "show2", name: "Show", season: 1, episode: 1 }, true, undefined]);
  assert.deepEqual(Object.keys(rowsOf(state, BOB)), [key("n1", "account-2")]);
  assert.deepEqual(state.userData![ADA]!.ratings, {
    [`movie:${key("n1")}`]: { value: 8, updatedAt: "2026-01-01T00:00:00.000Z", ids: [key("n1")] },
    "movie:tt1": { value: 5, updatedAt: "2026-01-01T00:00:00.000Z", ids: ["tt1", key("m3")] },
  });
  assert.equal(carryMovedTitles(state, { provider: "jellyfin", serverId: "server-1", items }), false, "doing it again after a restart changes nothing");
});

test("a moved title somebody opened at its new place already keeps the later play and every mark", () => {
  const old = row({ favorite: true, position: 40 });
  const opened = row({ itemId: "n1", position: 70, watched: true, updatedAt: "2026-02-01T00:00:00.000Z" });
  const state = mount({ [ADA]: { [old.key as string]: old, [opened.key as string]: opened } });
  const items = new Map([["m1", { id: "n1", remoteLibraryId: "remote-1", sources: new Map() }]]);
  assert.equal(carryMovedTitles(state, { provider: "jellyfin", serverId: "server-1", items }), true);
  assert.deepEqual(rowsOf(state, ADA), { [opened.key as string]: { ...opened, favorite: true } });
});

test("a Plex title that kept its number in another library is known there", () => {
  const at = { provider: "plex", itemId: "7" };
  const plexKey = (libraryNamespace: string) => remoteProgressKey({ provider: "plex", serverId: "server-1", accountId: "account-1", itemId: "7", libraryNamespace });
  const film = { ...row({ ...at, libraryUuid: "a", remoteGuid: "plex://movie/1", favorite: true }), key: plexKey("a") };
  const state = mount({ [ADA]: { [film.key]: film } });
  const items = new Map([["7", { id: "7", remoteLibraryId: "2", libraryUuid: "b", guid: "plex://movie/1", sources: new Map() }]]);
  assert.equal(carryMovedTitles(state, { provider: "plex", serverId: "server-1", items }), true);
  assert.deepEqual(rowsOf(state, ADA), { [plexKey("b")]: { ...film, key: plexKey("b"), libraryUuid: "b", remoteLibraryId: "2" } });
});

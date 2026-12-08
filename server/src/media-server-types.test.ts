import assert from "node:assert/strict";
import { test } from "node:test";
import { LIBRARY_ID } from "./libraries.js";
import {
  MEDIA_CONNECTION_ID,
  MEDIA_SECRET_REF,
  READ_ONLY_MEDIA_CAPABILITIES,
  REMOTE_LIBRARY_ID,
  adminMediaConnection,
  adminRemoteLibrary,
  capabilitiesOf,
  effectiveBrowseMode,
  effectiveMosaic,
  effectiveShowInFavorites,
  isMediaServerKind,
  newConnectionId,
  newRemoteLibraryId,
  progressIdentity,
  publicMediaConnection,
  publicRemoteLibrary,
  publicRemoteItem,
  remoteArtworkPath,
  remoteLibraryArtworkPath,
  remoteProgressKey,
  validateArtworkTag,
  validateMediaServerToken,
  type MediaConnectionRecord,
  type RemoteLibraryRecord,
} from "./media-server-types.js";
import type { ProviderItem } from "./media-server-provider.js";

const connection = (over: Partial<MediaConnectionRecord> = {}): MediaConnectionRecord => ({
  id: "mconn_00000000000000000000000000000000",
  provider: "jellyfin",
  name: "Living room",
  baseUrl: "https://media.example/prefix",
  allowLan: false,
  allowLoopback: false,
  serverId: "server-1",
  accountId: "user-1",
  enabled: true,
  generation: 3,
  addedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const library = (over: Partial<RemoteLibraryRecord> = {}): RemoteLibraryRecord => ({
  id: "rlib_00000000000000000000000000000000",
  connectionId: connection().id,
  remoteId: "lib-remote-1",
  name: "Films",
  type: "movie",
  enabled: true,
  order: 0,
  allowedUsers: ["u1"],
  showOnHome: true,
  showInContinueWatching: true,
  ...over,
});

test("the media-server kind guard accepts only the registered kinds", () => {
  assert.equal(isMediaServerKind("jellyfin"), true);
  assert.equal(isMediaServerKind("emby"), true);
  assert.equal(isMediaServerKind("plex"), true);
  for (const value of ["", undefined, 1, "Jellyfin"]) {
    assert.equal(isMediaServerKind(value), false, String(value));
  }
});

test("unknown media-server kinds have no capabilities", () => {
  assert.equal(capabilitiesOf("unknown"), undefined);
  assert.equal(capabilitiesOf("plex")?.ready, false);
  assert.equal(capabilitiesOf("jellyfin")?.distinctLibraryIds, true);
  assert.equal(capabilitiesOf("emby")?.distinctLibraryIds, true);
  assert.equal(capabilitiesOf("jellyfin")?.namespacedItemIds, false);
  assert.equal(capabilitiesOf("emby")?.namespacedItemIds, false);
  assert.equal(capabilitiesOf("plex")?.namespacedItemIds, true);
});

test("the progress key is a hashed ordered tuple, not a JSON object", () => {
  const identity = { provider: "jellyfin" as const, serverId: "s", accountId: "a", itemId: "i" };
  const key = remoteProgressKey(identity);
  assert.equal(key, "remote:7ec5bd3cabe8e0238b2b51256386b5bb56d57dd6f2ccefde97dde6b43f7aa708");
  assert.match(key, /^remote:[0-9a-f]{64}$/);
  assert.equal(key, remoteProgressKey({ ...identity }), "field order is stable");
  assert.notEqual(key, remoteProgressKey({ ...identity, accountId: "b" }));
  assert.notEqual(
    remoteProgressKey(identity),
    remoteProgressKey({ ...identity, serverId: "a", accountId: "s" }),
    "a swap of the tuple order is a different key",
  );
  assert.notEqual(key, remoteProgressKey({ ...identity, libraryNamespace: "section-a" }));
});

test("Plex progress identities include the section namespace and refuse a missing UUID", () => {
  const plex = connection({ provider: "plex" });
  assert.deepEqual(
    progressIdentity(plex, library({ remoteUuid: "section-a" }), "item-1"),
    { provider: "plex", serverId: "server-1", accountId: "user-1", itemId: "item-1", libraryNamespace: "section-a" },
  );
  assert.deepEqual(
    progressIdentity(connection(), library({ remoteUuid: "section-a" }), "item-1"),
    { provider: "jellyfin", serverId: "server-1", accountId: "user-1", itemId: "item-1" },
  );
  assert.throws(() => progressIdentity(plex, library(), "item-1"), { code: "not-found" });
});

test("generated handles use their prefixes and are disjoint from filesystem ids", () => {
  assert.match(newConnectionId(), MEDIA_CONNECTION_ID);
  assert.match(newRemoteLibraryId(), REMOTE_LIBRARY_ID);
  assert.equal(MEDIA_CONNECTION_ID.test("lib_ab12cd34"), false);
  assert.equal(REMOTE_LIBRARY_ID.test("lib_ab12cd34"), false);
  assert.equal(LIBRARY_ID.test(newRemoteLibraryId()), false);
  assert.equal(MEDIA_SECRET_REF.test("msecret_" + "a".repeat(32)), true);
});

test("read-only capabilities are frozen and every one is false", () => {
  assert.equal(Object.isFrozen(READ_ONLY_MEDIA_CAPABILITIES), true);
  assert.deepEqual(READ_ONLY_MEDIA_CAPABILITIES, {
    rename: false,
    move: false,
    delete: false,
    identify: false,
    writeArtwork: false,
    downloadToLibrary: false,
    downloadToDevice: false,
  });
});

test("the member projection is an allow-list that strips injected fields", () => {
  const injected = { ...connection(), accountId: "secret-account", baseUrl: "https://10.0.0.1", secretRef: "msecret_" + "b".repeat(32) };
  const projected = publicMediaConnection(injected);
  assert.deepEqual(Object.keys(projected).sort(), ["configured", "enabled", "generation", "id", "name", "provider"]);
  assert.equal(projected.configured, true);
  assert.equal("baseUrl" in projected, false);
  assert.equal("accountId" in projected, false);
  assert.equal("serverId" in projected, false);
  assert.equal("secretRef" in projected, false);
});

test("the admin projection keeps verified identity and address policy but never the secret ref", () => {
  const projected = adminMediaConnection({ ...connection(), secretRef: "msecret_" + "c".repeat(32) });
  assert.equal(projected.baseUrl, "https://media.example/prefix");
  assert.equal(projected.allowLan, false);
  assert.equal(projected.accountId, "user-1");
  assert.equal(projected.configured, true);
  assert.equal("secretRef" in projected, false);
  assert.equal("addedAt" in projected, false);
});

test("the remote-library projection never spreads the record and always carries capabilities", () => {
  const injected = { ...library({ remoteUuid: "section-uuid" }), root: "/etc", writeArtwork: true, secretRef: "x" };
  const projected = publicRemoteLibrary(injected);
  assert.equal("root" in projected, false);
  assert.equal("writeArtwork" in projected, false);
  assert.equal("secretRef" in projected, false);
  assert.deepEqual(projected.capabilities, READ_ONLY_MEDIA_CAPABILITIES);
  assert.equal("allowedUsers" in projected, false);
  assert.equal("remoteUuid" in projected, false);
  const admin = adminRemoteLibrary(injected);
  assert.equal(admin.remoteUuid, "section-uuid");
  assert.deepEqual(admin.allowedUsers, ["u1"]);
  admin.allowedUsers.push("mutated");
  assert.deepEqual(library().allowedUsers, ["u1"], "the projection copies the grant list");
});

test("token validation accepts the printable boundary and refuses the rest", () => {
  assert.equal(validateMediaServerToken("a".repeat(8192)), "a".repeat(8192));
  assert.equal(validateMediaServerToken("!"), "!");
  assert.throws(() => validateMediaServerToken("a".repeat(8193)), { code: "invalid-input" });
  assert.throws(() => validateMediaServerToken(""), { code: "invalid-input" });
  assert.throws(() => validateMediaServerToken('ab"cd'), { code: "invalid-input" });
  assert.throws(() => validateMediaServerToken("ab\\cd"), { code: "invalid-input" });
  assert.throws(() => validateMediaServerToken("ab\ncd"), { code: "invalid-input" });
  assert.throws(() => validateMediaServerToken("héllo"), { code: "invalid-input" });
  assert.throws(() => validateMediaServerToken(42), { code: "invalid-input" });
});

test("the effective display defaults follow the library type and only an explicit false opts out", () => {
  for (const kind of ["jellyfin", "emby"] as const) {
    for (const type of ["movie", "series", "mixed"] as const) {
      for (const browseMode of [undefined, "folders", "titles"] as const) {
        const expected = browseMode ?? (type === "mixed" ? "folders" : "titles");
        assert.equal(effectiveBrowseMode(library({ type, ...(browseMode === undefined ? {} : { browseMode }) }), kind), expected);
      }
    }
  }
  assert.equal(effectiveMosaic(library()), true);
  assert.equal(effectiveMosaic(library({ mosaic: false })), false);
  assert.equal(effectiveShowInFavorites(library()), true);
  assert.equal(effectiveShowInFavorites(library({ showInFavorites: false })), false);

  const projected = publicRemoteLibrary(library({ type: "mixed" }));
  assert.equal(projected.browseMode, "folders");
  assert.equal(projected.mosaic, true);
  assert.equal(projected.showInFavorites, true);
  assert.deepEqual(adminRemoteLibrary(library({ type: "mixed", mosaic: false })).mosaic, false);
});

test("the item projection strips the internal image flag and still carries both artwork paths", () => {
  const item: ProviderItem = {
    id: "f1",
    name: "Folder",
    type: "folder",
    providerIds: {},
    premiereDate: "2026-09-30T20:00:00.000Z",
    hasPrimaryImage: true,
  };
  const projected = publicRemoteItem(item, "rlib_00000000000000000000000000000000");
  assert.equal("hasPrimaryImage" in projected, false, "the internal flag never reaches a client");
  assert.equal("hasBackdropImage" in projected, false, "no second internal flag leaks either");
  assert.equal(projected.premiereDate, "2026-09-30T20:00:00.000Z", "the public premiere date reaches the client");
  assert.equal(projected.poster, "/api/remote-libraries/rlib_00000000000000000000000000000000/items/f1/artwork/Primary?c=2");
  assert.equal(projected.wide, "/api/remote-libraries/rlib_00000000000000000000000000000000/items/f1/artwork/Backdrop?c=2");
});

test("the item projection omits a path only for a fact the metadata proves absent", () => {
  const libraryId = "rlib_00000000000000000000000000000000";
  const present = publicRemoteItem(
    { id: "i1", name: "Present", type: "movie", providerIds: {}, hasPrimaryImage: true, hasBackdropImage: true },
    libraryId,
  );
  assert.equal(present.poster, `/api/remote-libraries/${libraryId}/items/i1/artwork/Primary?c=2`);
  assert.equal(present.wide, `/api/remote-libraries/${libraryId}/items/i1/artwork/Backdrop?c=2`);
  assert.equal("hasPrimaryImage" in present, false);
  assert.equal("hasBackdropImage" in present, false);

  const absent = publicRemoteItem(
    { id: "i2", name: "Absent", type: "movie", providerIds: {}, hasPrimaryImage: false, hasBackdropImage: false },
    libraryId,
  );
  assert.equal("poster" in absent, false, "a proven-absent poster emits no path");
  assert.equal("wide" in absent, false, "a proven-absent backdrop emits no path");
  assert.equal("hasPrimaryImage" in absent, false);
  assert.equal("hasBackdropImage" in absent, false);

  const unknown = publicRemoteItem({ id: "i3", name: "Unknown", type: "movie", providerIds: {} }, libraryId);
  assert.equal(unknown.poster, `/api/remote-libraries/${libraryId}/items/i3/artwork/Primary?c=2`, "an unknown primary keeps the legacy path");
  assert.equal(unknown.wide, `/api/remote-libraries/${libraryId}/items/i3/artwork/Backdrop?c=2`, "an unknown backdrop keeps the legacy path");

  const halfKnown = publicRemoteItem(
    { id: "i4", name: "Half", type: "movie", providerIds: {}, hasPrimaryImage: false },
    libraryId,
  );
  assert.equal("poster" in halfKnown, false, "each role is decided on its own fact");
  assert.equal(halfKnown.wide, `/api/remote-libraries/${libraryId}/items/i4/artwork/Backdrop?c=2`);
});

test("the artwork tag contract is a bounded URL-safe alphabet", () => {
  assert.equal(validateArtworkTag("Abc.def-123_~"), "Abc.def-123_~");
  assert.equal(validateArtworkTag("a".repeat(128)), "a".repeat(128));
  for (const bad of ["", "a".repeat(129), "bad tag", "a&b", "a%20b", "a/b", "a?b", "héllo", 42, null, undefined]) {
    assert.throws(() => validateArtworkTag(bad), { code: "invalid-input" }, String(bad));
  }
});

test("the item projection emits a tagged same-origin URL and scrubs the internal tag", () => {
  const libraryId = "rlib_00000000000000000000000000000000";
  const projected = publicRemoteItem(
    { id: "i1", name: "Tagged", type: "movie", providerIds: {}, hasPrimaryImage: true, hasBackdropImage: true, primaryImageTag: "p.1~x", backdropImageTag: "b-2", childCount: 4 },
    libraryId,
  );
  assert.equal(projected.poster, `/api/remote-libraries/${libraryId}/items/i1/artwork/Primary?c=2&tag=p.1~x`);
  assert.equal(projected.wide, `/api/remote-libraries/${libraryId}/items/i1/artwork/Backdrop?c=2&tag=b-2`);
  assert.equal(projected.childCount, 4, "the child count is ordinary metadata and stays on the projection");
  assert.equal("primaryImageTag" in projected, false, "the raw tag never leaves the server");
  assert.equal("backdropImageTag" in projected, false);
  const untagged = publicRemoteItem({ id: "i2", name: "Legacy", type: "movie", providerIds: {} }, libraryId);
  assert.equal(untagged.poster, `/api/remote-libraries/${libraryId}/items/i2/artwork/Primary?c=2`, "an unknown fact keeps the legacy untagged URL");
});

test("remoteArtworkPath encodes a tag defensively and accepts no library or role injection", () => {
  const libraryId = "rlib_00000000000000000000000000000000";
  assert.equal(
    remoteArtworkPath(libraryId, "i", "Primary", "a&b"),
    `/api/remote-libraries/${libraryId}/items/i/artwork/Primary?c=2&tag=a%26b`,
  );
  assert.equal(remoteArtworkPath(libraryId, "i", "Backdrop"), `/api/remote-libraries/${libraryId}/items/i/artwork/Backdrop?c=2`);
  assert.equal(
    remoteLibraryArtworkPath(libraryId, "Primary", "a&b"),
    `/api/remote-libraries/${libraryId}/artwork/Primary?c=2&tag=a%26b`,
  );
});

test("a wide tile draws the Thumb when the row has one and the Backdrop otherwise", () => {
  const libraryId = "rlib_00000000000000000000000000000000";
  const both = publicRemoteItem(
    { id: "i1", name: "Both", type: "movie", providerIds: {}, primaryImageTag: "p1", backdropImageTag: "b1", thumbImageTag: "t1" },
    libraryId,
  );
  assert.equal(both.wide, `/api/remote-libraries/${libraryId}/items/i1/artwork/Thumb?c=2&tag=t1`, "the landscape still wins");
  assert.equal(both.fanart, `/api/remote-libraries/${libraryId}/items/i1/artwork/Backdrop?c=2&tag=b1`, "the hero keeps the Backdrop");

  const withoutThumb = publicRemoteItem({ id: "i2", name: "Backdrop", type: "movie", providerIds: {}, backdropImageTag: "b2" }, libraryId);
  assert.equal(withoutThumb.wide, `/api/remote-libraries/${libraryId}/items/i2/artwork/Backdrop?c=2&tag=b2`);
  assert.equal(withoutThumb.fanart, `/api/remote-libraries/${libraryId}/items/i2/artwork/Backdrop?c=2&tag=b2`);

  const neither = publicRemoteItem(
    { id: "i3", name: "Neither", type: "movie", providerIds: {}, hasThumbImage: false, hasBackdropImage: false },
    libraryId,
  );
  assert.equal("wide" in neither, false, "two proven-absent roles emit no path");
  assert.equal("fanart" in neither, false);

  const thumbOnly = publicRemoteItem(
    { id: "i4", name: "Still", type: "movie", providerIds: {}, hasPrimaryImage: false, hasBackdropImage: false, hasThumbImage: true, thumbImageTag: "t4" },
    libraryId,
  );
  assert.equal(thumbOnly.wide, `/api/remote-libraries/${libraryId}/items/i4/artwork/Thumb?c=2&tag=t4`);
  assert.equal("poster" in thumbOnly, false);
  assert.equal("fanart" in thumbOnly, false, "a proven-absent backdrop emits no hero picture");
  assert.equal("hasThumbImage" in thumbOnly, false, "the internal thumb facts never reach a client");
  assert.equal("thumbImageTag" in thumbOnly, false);
});

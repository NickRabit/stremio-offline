import assert from "node:assert/strict";
import test from "node:test";
import { isInternalMediaPath, mediaChildPath, MediaResources, openMediaUrl, ResourceError, safeSourceText, sealedMediaUrl, stableSourceKey, streamKind } from "./media-resources.js";
import { isRemoteMediaStream, openRemoteContent, sealRemoteContent } from "./media-server-reference.js";

const owner = { userId: "user-a", sid: "owner-a", expiresAt: 10_000_000 };
const source = { url: "https://provider-canary.test/private-canary?token=query-canary", title: "Movie query-canary", behaviorHints: { proxyHeaders: { request: { Authorization: "Bearer header-canary" } } }, subtitles: [{ url: "https://subtitle-canary.test/sub?secret=sub-canary", lang: "cs" }] };
const sealedFor = (over: { userId?: string; sid?: string; expiresAt?: number; itemId?: string; mediaSourceId?: string } = {}) => sealRemoteContent({
  provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: over.itemId ?? "item-1",
  connectionId: `mconn_${"a".repeat(32)}`, libraryId: `rlib_${"b".repeat(32)}`,
  generation: 2, mediaSourceId: over.mediaSourceId ?? "source-1",
  owner: { userId: over.userId ?? owner.userId, sid: over.sid ?? owner.sid, expiresAt: over.expiresAt ?? owner.expiresAt, secretStamp: "c".repeat(64) },
});

test("a raw infoHash is a torrent, not a playable HTTP source", () => {
  const registry = new MediaResources(() => 0);
  const publicSource = registry.publicStream({
    infoHash: "59e11cef8c2152ac73681092844ebd3db19025bc", fileIdx: 0,
    name: "1080p WEB", title: "Movie 2 GB",
  }, owner);
  assert.equal(publicSource.kind, "torrent");
  assert.equal(publicSource.playable, false);
  const stored = registry.get(publicSource.sourceId, owner.sid, "source").stream;
  assert.equal(stored.infoHash, "59e11cef8c2152ac73681092844ebd3db19025bc");
  assert.equal(stored.fileIdx, 0);
  assert.equal("url" in publicSource, false);
  assert.equal(JSON.stringify(publicSource).includes("59e11cef"), false);
});

test("a magnet URL is stored as an infoHash and shown as a torrent", () => {
  const registry = new MediaResources(() => 0);
  const publicSource = registry.publicStream({ url: "magnet:?xt=urn:btih:59e11cef8c2152ac73681092844ebd3db19025bc&dn=Movie" }, owner);
  assert.equal(publicSource.kind, "torrent");
  assert.equal(publicSource.playable, false);
  assert.equal(registry.get(publicSource.sourceId, owner.sid, "source").stream.infoHash, "59e11cef8c2152ac73681092844ebd3db19025bc");
  assert.equal(registry.get(publicSource.sourceId, owner.sid, "source").stream.url, undefined);
});

test("public sources allowlist fields and never contain provider addresses or encoded credentials", () => {
  const registry = new MediaResources(() => 0);
  const publicSource = registry.publicStream({ ...source, unknown: { secret: source.url }, externalUrl: source.url, name: encodeURIComponent(source.url), description: Buffer.from(source.url).toString("base64url") }, owner);
  const serialized = JSON.stringify(publicSource);
  assert.match(publicSource.sourceId, /^[A-Za-z0-9_-]{43}$/);
  for (const secret of [source.url, "query-canary", "provider-canary.test", "header-canary", "subtitle-canary.test"]) {
    for (const value of [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64"), Buffer.from(secret).toString("base64url")]) assert.ok(!serialized.includes(value), value);
  }
  assert.equal(publicSource.playable, true);
  assert.equal(publicSource.capabilities, undefined);
  assert.equal("url" in publicSource, false);
  assert.equal("unknown" in publicSource, false);
  assert.equal("proxyHeaders" in publicSource.behaviorHints, false);
});

test("a filename shared with the source path remains readable while the path token and credentials do not", () => {
  const filenames = ["Movie.2026.1080p.mkv", "Movie.2026.mts", "Movie.2026.html"];
  const credentialsStream = { url: "https://user-canary:password-canary@provider-canary.test:8443/download/private-canary/film.mkv?token=query-canary" };
  for (const filename of filenames) {
    const stream = {
      url: `https://user-canary:password-canary@provider-canary.test:8443/download/private-canary/${filename}?token=query-canary`,
      title: filename,
      behaviorHints: { filename },
    };
    assert.equal(safeSourceText(stream.title, stream), filename);
    assert.equal(safeSourceText(stream.behaviorHints.filename, stream), filename);
  }
  assert.equal(safeSourceText("private-canary", credentialsStream), "[redacted]");
  assert.equal(safeSourceText("provider-canary.test", credentialsStream), "[redacted]");
  assert.equal(safeSourceText("PROVIDER-CANARY.TEST", credentialsStream), "[redacted]");
  assert.equal(safeSourceText("CDN.PROVIDER-CANARY.TEST", credentialsStream), "[redacted]");
  assert.equal(safeSourceText("CDN%2EPROVIDER-CANARY%2ETEST", credentialsStream), "[redacted]");
  assert.equal(safeSourceText("provider-canary%2Etest:8443", credentialsStream), "[redacted]");
  assert.equal(safeSourceText("Film.comedy", { url: "https://film.com/movie.mkv" }), "Film.comedy");
  assert.equal(safeSourceText("film.comedy", { url: "https://film.com/movie.mkv" }), "film.comedy");
  assert.equal(safeSourceText("provider-canary.test:8443", credentialsStream), "[redacted]");
  assert.equal(safeSourceText("provider-canary.test.", credentialsStream), "[redacted]");
  assert.equal(safeSourceText("%70rovider.example", { url: "https://provider.example/film.mkv" }), "[redacted]");
  assert.equal(safeSourceText("CDN.%70%72%6F%76%69%64%65%72%2E%65%78%61%6D%70%6C%65:8443",
    { url: "https://provider.example:8443/film.mkv" }), "[redacted]");
  const seriesFilename = "Zkušební seriál S01E01.mkv";
  const seriesStream = {
    url: `file://Zku%C5%A1ebn%C3%AD%20seri%C3%A1l/${encodeURIComponent(seriesFilename)}`,
    title: seriesFilename,
    behaviorHints: { filename: seriesFilename },
  };
  assert.equal(safeSourceText(seriesFilename, seriesStream), seriesFilename);
  assert.equal(safeSourceText("user-canary", credentialsStream), "[redacted]");
  assert.equal(safeSourceText("password-canary", credentialsStream), "[redacted]");
  assert.equal(safeSourceText("query-canary", credentialsStream), "[redacted]");
});

test("encoded secrets are redacted in their decoded form too", () => {
  const stream = { url: "https://user%40canary:password%2Dcanary@provider.test./download/account%252Dtoken/film.mkv" };

  assert.equal(safeSourceText("user@canary", stream), "[redacted]");
  assert.equal(safeSourceText("password-canary", stream), "[redacted]");
  assert.equal(safeSourceText("account-token", stream), "[redacted]");
  assert.equal(safeSourceText("☃", { url: "https://provider.test/%E2%98%83" }), "☃");
  assert.equal(safeSourceText("MÜNICH.EXAMPLE", { url: "https://münich.example/film.mkv" }), "[redacted]");
  assert.equal(safeSourceText("M%C3%9CNICH.EXAMPLE", { url: "https://münich.example/film.mkv" }), "[redacted]");
  assert.equal(safeSourceText("CDN.M%C3%9CNICH%2EEXAMPLE", { url: "https://münich.example/film.mkv" }), "[redacted]");
  assert.equal(safeSourceText("M%C3%9Cn%C3%AFch.example", { url: "https://münïch.example/film.mkv" }), "[redacted]");
  assert.equal(safeSourceText("CDN.M%C3%9CN%C3%AFCH%2Eexample", { url: "https://münïch.example/film.mkv" }), "[redacted]");
  assert.equal(safeSourceText("mu\u0308nïch.example", { url: "https://münïch.example/film.mkv" }), "[redacted]");
  assert.equal(safeSourceText("CDN.mu%CC%88n%C3%AFch%2Eexample", { url: "https://münïch.example/film.mkv" }), "[redacted]");
  assert.equal(safeSourceText("CDN。provider。example:8443", { url: "https://provider.example:8443/film.mkv" }), "[redacted]");
  assert.equal(safeSourceText("CDN%E3%80%82provider%EF%BC%8Eexample:8443", { url: "https://provider.example:8443/film.mkv" }), "[redacted]");
  assert.equal(safeSourceText("ｐｒｏｖｉｄｅｒ．ｅｘａｍｐｌｅ", { url: "https://provider.example/film.mkv" }), "[redacted]");
  for (const hostname of ["0x7f.0.0.1", "0177.0.0.1", "2130706433", "127.1"]) {
    assert.equal(safeSourceText(hostname, { url: "https://127.0.0.1/film.mkv" }), "[redacted]");
  }
  for (const hostname of ["[2001:0db8:0:0:0:0:0:1]", "[2001:db8:0:0::1]"]) {
    assert.equal(safeSourceText(hostname, { url: "https://[2001:db8::1]/film.mkv" }), "[redacted]");
  }
  for (const [hostname, source] of [["℡.example", "tel.example"], ["ﬃ.example", "ffi.example"],
    ["ⅰ.example", "i.example"], ["①.example", "1.example"], ["ⓐ.example", "a.example"]]) {
    assert.equal(safeSourceText(hostname, { url: `https://${source}/film.mkv` }), "[redacted]");
  }
  assert.equal(safeSourceText("%E2%84%A1.example", { url: "https://tel.example/film.mkv" }), "[redacted]");
});

test("an extension on a path token does not make it a display filename", () => {
  const filename = "Movie.2026.mkv";
  const stream = {
    url: `https://provider.test/download/account-token.mp4/${filename}`,
    title: "account-token.mp4",
    behaviorHints: { filename },
  };

  assert.equal(safeSourceText(stream.title, stream), "[redacted]");
  assert.equal(safeSourceText(filename, stream), filename);
});

test("a library source may expose its own local subtitle sidecars", () => {
  const registry = new MediaResources(() => 0);
  const publicSource = registry.publicStream({ url: "file://Show/01.mkv", subtitles: [{ url: "file://Show/01.cs.vtt", lang: "cs" }] }, owner);
  assert.equal(publicSource.subtitles.length, 1);
  assert.equal(publicSource.subtitles[0].lang, "cs");
  assert.equal(registry.get(publicSource.subtitles[0].subtitleId, owner.sid, "subtitle").stream.url, "file://Show/01.cs.vtt");
});

test("resources enforce owners, scope, expiry, revocation and deduplication", () => {
  let now = 0;
  const registry = new MediaResources(() => now);
  const id = registry.add(source, owner, "source");
  assert.equal(registry.add(source, owner, "source"), id);
  assert.throws(() => registry.get(id, "owner-b", "source"), { status: 404 });
  assert.throws(() => registry.get(id, owner.sid, "media"), { status: 404 });
  now = 30 * 60_000;
  assert.throws(() => registry.get(id, owner.sid, "source"), { status: 410, code: "RESOURCE_EXPIRED" });
  assert.throws(() => registry.get(id, "owner-b", "source"), { status: 404 });
  const fresh = registry.add(source, owner, "source");
  assert.notEqual(fresh, id);
  registry.revoke(owner.sid);
  assert.throws(() => registry.get(fresh, owner.sid, "source"), { status: 404 });
});

test("listing a source again keeps it alive as long as a new listing would", () => {
  let now = 0;
  const registry = new MediaResources(() => now);
  const id = registry.add(source, owner, "source");
  now = 20 * 60_000;
  assert.equal(registry.add(source, owner, "source"), id);
  now = 45 * 60_000;
  assert.equal(registry.get(id, owner.sid, "source").stream.url, source.url);
  now = 50 * 60_000;
  assert.throws(() => registry.get(id, owner.sid, "source"), { status: 410, code: "RESOURCE_EXPIRED" });
});

test("playback claims survive selection expiry but not auth expiry or parent removal", () => {
  let now = 0;
  const registry = new MediaResources(() => now);
  const first = registry.mediaStream(source, owner);
  const second = registry.mediaStream(source, owner);
  assert.notEqual(first.resourceId, second.resourceId);
  const child = registry.add({ url: "https://cdn.test/segment" }, owner, "media", first.resourceId);
  now = 31 * 60_000;
  assert.equal(registry.get(child, owner.sid, "media").owner.sid, owner.sid);
  registry.remove(first.resourceId);
  assert.throws(() => registry.get(child, owner.sid, "media"), { status: 404 });
  assert.equal(registry.path(second.stream), `/api/media/${second.resourceId}`);
  now = owner.expiresAt;
  assert.throws(() => registry.get(second.resourceId, owner.sid, "media"), { status: 410 });
});

test("internal claims are readable only by the server and release idempotently", () => {
  const registry = new MediaResources(() => 0);
  const claim = registry.claimInternal(source, 60_000);
  const id = claim.path.split("/").pop()!;
  assert.equal(registry.get(id, undefined, "media", true).stream.url, source.url);
  assert.throws(() => registry.get(id, "any-session", "media"), { status: 404 });
  claim.release();
  claim.release();
  assert.throws(() => registry.get(id, undefined, "media", true), { status: 404 });
});

test("internal claims refuse remote media-server streams and expire at their lifetime", () => {
  let now = 1_000;
  const registry = new MediaResources(() => now);
  assert.throws(() => registry.claimInternal({ url: sealedFor() }, 60_000), { status: 404, code: "RESOURCE_NOT_FOUND" });
  const claim = registry.claimInternal(source, 5_000);
  const id = claim.path.split("/").pop()!;
  now += 4_999;
  assert.equal(registry.get(id, undefined, "media", true).id, id);
  now += 1;
  assert.throws(() => registry.get(id, undefined, "media", true), { status: 410, code: "RESOURCE_EXPIRED" });
});

test("playlist children are sealed onto the parent instead of stored", () => {
  const registry = new MediaResources(() => 0, 2);
  const parent = registry.mediaStream(source, owner);
  const url = "https://cdn.test/seg-1.ts";
  const token = sealedMediaUrl(parent.resourceId, url);
  assert.equal(openMediaUrl(parent.resourceId, token), url);
  assert.equal(openMediaUrl(parent.resourceId, token), url);
  assert.equal(openMediaUrl("other-parent", token), undefined);
  assert.equal(openMediaUrl(parent.resourceId, "forged"), undefined);
  assert.match(mediaChildPath(parent.resourceId, url), new RegExp(`^/api/media/${parent.resourceId}/u/[A-Za-z0-9_-]+$`));
  assert.equal(isInternalMediaPath(`/media/${parent.resourceId}`), true);
  assert.equal(isInternalMediaPath(`/media/${parent.resourceId}/u/${token}`), true);
  assert.equal(isInternalMediaPath(`/media/${parent.resourceId}/other`), false);
  // Sealing must not spend a registry slot — a long VOD would otherwise 429.
  assert.ok(registry.add({ url: "https://other.test" }, owner, "source"));
});

test("count and byte budgets fail safely without evicting active playback", () => {
  const registry = new MediaResources(() => 0, 1);
  const active = registry.mediaStream(source, owner);
  assert.throws(() => registry.add({ url: "https://other.test" }, owner, "source"), { status: 429 });
  assert.equal(registry.get(active.resourceId, owner.sid, "media").id, active.resourceId);
  assert.throws(() => new MediaResources(() => 0, 10, 10).add(source, owner, "source"), ResourceError);
});

test("claimed subtitles inherit playback lifetime and are revoked with their parent", () => {
  let now = 0;
  const registry = new MediaResources(() => now);
  const selected = registry.add({ url: "https://provider.test/sub" }, owner, "subtitle");
  const media = registry.mediaStream(source, owner);
  const claimed = registry.add(registry.get(selected, owner.sid, "subtitle").stream, owner, "subtitle", media.resourceId);
  now = 31 * 60_000;
  assert.throws(() => registry.get(selected, owner.sid, "subtitle"), { status: 410 });
  assert.equal(registry.get(claimed, owner.sid, "subtitle").parent, media.resourceId);
  registry.remove(media.resourceId);
  assert.throws(() => registry.get(claimed, owner.sid, "subtitle"), { status: 404 });
});

test("selection creation is rate limited but duplicate lookups do not consume capacity", () => {
  let now = 0;
  const registry = new MediaResources(() => now, 10, 100_000, 1);
  const first = registry.add(source, owner, "source");
  assert.equal(registry.add(source, owner, "source"), first);
  assert.throws(() => registry.add({ url: "https://other.test" }, owner, "source"), { status: 429 });
  now = 60_000;
  assert.ok(registry.add({ url: "https://other.test" }, owner, "source"));
});

test("subtitle tracks ride along with their listing instead of spending the window", () => {
  const registry = new MediaResources(() => 0, 100, 100_000, 1);
  const [listed] = registry.listing([{ ...source, subtitles: [{ url: "https://a.test/1" }, { url: "https://a.test/2" }] }], owner);
  assert.equal(listed.subtitles.length, 2);
  assert.throws(() => registry.listing([{ url: "https://other.test" }], owner), { status: 429 });
});

test("a listing spends one charge however many streams the provider answers with", () => {
  let now = 0;
  const registry = new MediaResources(() => now, 500, 10_000_000, 1);
  const listed = registry.listing(Array.from({ length: 200 }, (_, index) => ({ url: `https://provider.test/${index}` })), owner);
  assert.equal(listed.length, 200);
  // The one click that asked for them is what the window counts, not the provider's catalogue size.
  assert.throws(() => registry.listing([{ url: "https://other.test" }], owner), { status: 429 });
  now = 60_000;
  assert.equal(registry.listing([{ url: "https://other.test" }], owner).length, 1);
});

test("a full registry drops the oldest selections instead of refusing new ones", () => {
  const registry = new MediaResources(() => 0, 3);
  const active = registry.mediaStream(source, owner);
  const stale = registry.add({ url: "https://stale.test" }, owner, "source");
  const kept = registry.add({ url: "https://kept.test" }, owner, "source");
  const fresh = registry.add({ url: "https://fresh.test" }, owner, "source");
  assert.throws(() => registry.get(stale, owner.sid, "source"), { status: 410, code: "RESOURCE_EXPIRED" });
  assert.equal(registry.get(kept, owner.sid, "source").id, kept);
  assert.equal(registry.get(fresh, owner.sid, "source").id, fresh);
  assert.equal(registry.get(active.resourceId, owner.sid, "media").id, active.resourceId);
});

test("a released media resource leaves its owner a tombstone instead of a plain miss", () => {
  const registry = new MediaResources(() => 0);
  const released = registry.mediaStream(source, owner);
  registry.remove(released.resourceId, true);
  assert.throws(() => registry.get(released.resourceId, owner.sid, "media"), { status: 410, code: "RESOURCE_EXPIRED" });
  const dropped = registry.mediaStream(source, owner);
  registry.remove(dropped.resourceId);
  assert.throws(() => registry.get(dropped.resourceId, owner.sid, "media"), { status: 404, code: "RESOURCE_NOT_FOUND" });
});

test("a subtitle child is tombstoned with the media resource it hangs off", () => {
  const registry = new MediaResources(() => 0);
  const media = registry.mediaStream(source, owner);
  const child = registry.add({ url: "https://provider.test/sub" }, owner, "subtitle", media.resourceId);
  registry.remove(media.resourceId, true);
  assert.throws(() => registry.get(child, owner.sid, "subtitle"), { status: 410, code: "RESOURCE_EXPIRED" });
});

test("internal probe paths renew after expiry without reviving playback claims", () => {
  let now = 0;
  const registry = new MediaResources(() => now);
  const first = registry.path(source);
  assert.equal(registry.path(source), first);
  now = 30 * 60_000 - 1;
  registry.add({ url: "https://other.test/movie" }, owner, "source");
  now += 1;
  const renewed = registry.path(source);
  assert.notEqual(renewed, first);
  assert.equal(registry.get(renewed.split("/").pop()!, "internal", "media").stream.url, source.url);
  const claim = registry.mediaStream(source, owner);
  registry.remove(claim.resourceId);
  assert.equal(registry.path(claim.stream), `/api/media/${claim.resourceId}`);
  assert.throws(() => registry.get(claim.resourceId, owner.sid, "media"), { status: 404 });
  const expiredClaim = registry.mediaStream(source, owner);
  now = owner.expiresAt;
  assert.equal(registry.path(expiredClaim.stream), `/api/media/${expiredClaim.resourceId}`);
  assert.throws(() => registry.get(expiredClaim.resourceId, owner.sid, "media"), { status: 410 });
});

test("a valid sealed media-server source is a remote stream without leaking its address", () => {
  const registry = new MediaResources(() => 0);
  const sealed = sealedFor();
  const publicSource = registry.publicStream({ url: sealed }, owner);
  assert.equal(publicSource.kind, "remote");
  assert.equal(publicSource.playable, true);
  assert.equal(publicSource.provider, "jellyfin");
  assert.equal(publicSource.libraryId, `rlib_${"b".repeat(32)}`);
  assert.equal(publicSource.capabilities?.downloadToLibrary, false);
  assert.ok(publicSource.remoteItem);
  assert.equal(publicSource.remoteItem!.mediaSourceId, "source-1");
  const stored = registry.get(publicSource.sourceId, owner.sid, "source").stream;
  assert.equal(stored.url, sealed, "the signed address survives normalization");
  assert.equal(isRemoteMediaStream(structuredClone(stored)), true, "and survives a structured clone");
  assert.equal(openRemoteContent(stored.url)!.itemId, "item-1");
  assert.equal(JSON.stringify(publicSource).includes("media-server:"), false);
});

test("a malformed media-server attempt is refused instead of falling back to a generic source", () => {
  const registry = new MediaResources(() => 0);
  assert.equal(streamKind({ url: "media-server:garbage" }), "unsupported");
  assert.equal(streamKind({ url: sealedFor() }), "remote");
  assert.throws(() => registry.publicStream({ url: "media-server:garbage" }, owner), { status: 404, code: "RESOURCE_NOT_FOUND" });
  assert.throws(() => registry.listing([{ url: "media-server:garbage" }], owner), { status: 404 });
});

test("an unbound remote source cannot become an internal probe address", () => {
  const registry = new MediaResources(() => 0);
  assert.throws(() => registry.path({ url: sealedFor() }), { status: 404, code: "RESOURCE_NOT_FOUND" });
  const claimed = registry.mediaStream({ url: sealedFor() }, owner);
  assert.equal(registry.path(claimed.stream), `/api/media/${claimed.resourceId}`, "a bound remote still has a wire path");
});

test("a sealed source is only recorded for the session it was sealed for", () => {
  const now = 1_000;
  const referenceExpiry = 10_000;
  const registry = new MediaResources(() => now);
  const renewedOwner = { ...owner, expiresAt: referenceExpiry + 10 * 24 * 60 * 60 * 1000 };
  assert.throws(() => registry.publicStream({ url: sealedFor({ sid: "other" }) }, owner), { status: 404 });
  assert.throws(() => registry.publicStream({ url: sealedFor({ userId: "user-b" }) }, owner), { status: 404 });
  const id = registry.add({ url: sealedFor({ expiresAt: referenceExpiry }) }, renewedOwner, "source");
  assert.equal(registry.get(id, owner.sid, "source").expiresAt, referenceExpiry);
});

const INFO_HASH = "59e11cef8c2152ac73681092844ebd3db19025bc";

test("the five kinds of source each hash to their own handle, and the same source keeps one", () => {
  const sealed = sealedFor();
  const keys = {
    mediaServer: stableSourceKey({ url: sealed }, "remote"),
    torrent: stableSourceKey({ infoHash: INFO_HASH.toUpperCase(), fileIdx: 0 }, "torrent"),
    library: stableSourceKey({ url: "file://Films/Heat/Heat.mkv" }, "library"),
    addonFile: stableSourceKey({ url: "https://a.test/1", addonKey: "torrentio", name: "4K", behaviorHints: { filename: "Heat.1995.4K.mkv", videoSize: 8_000_000 } }, "remote"),
    addonRow: stableSourceKey({ url: "https://b.test/2", addonKey: "torrentio", name: "1080p" }, "remote"),
  };
  for (const [name, key] of Object.entries(keys)) assert.match(key, /^[mtfau]:[0-9a-f]{24}$/, name);
  assert.deepEqual(Object.values(keys).map((key) => key.slice(0, 2)), ["m:", "t:", "f:", "a:", "u:"]);
  assert.equal(new Set(Object.values(keys)).size, 5, "two sources of one kind never share a handle");
  // The hash reads the fields, so its case and a repeated call change nothing.
  assert.equal(keys.torrent, stableSourceKey({ infoHash: INFO_HASH, fileIdx: 0 }, "torrent"));
  assert.notEqual(keys.torrent, stableSourceKey({ infoHash: INFO_HASH, fileIdx: 1 }, "torrent"));
  assert.notEqual(keys.mediaServer, stableSourceKey({ url: sealedFor({ mediaSourceId: "source-2" }) }, "remote"));
  assert.notEqual(keys.library, stableSourceKey({ url: "file://Films/Ronin/Ronin.mkv" }, "library"));
  assert.notEqual(keys.addonFile, stableSourceKey({ url: "https://a.test/1", addonKey: "torrentio", name: "4K", behaviorHints: { filename: "Heat.1995.4K.mkv", videoSize: 9_000_000 } }, "remote"));
  assert.notEqual(keys.addonRow, stableSourceKey({ url: "https://b.test/2", addonKey: "other-addon", name: "1080p" }, "remote"));
  // Nothing an address holds reaches the handle.
  for (const raw of [sealed, "file://Films/Heat/Heat.mkv", "https://a.test/1", "https://b.test/2"]) {
    for (const key of Object.values(keys)) assert.equal(key.includes(raw), false, raw);
  }
  // An addon row with no address of its own is still told from another one.
  assert.notEqual(stableSourceKey({ externalUrl: "https://addon.test/watch" }, "unsupported"), stableSourceKey({ externalUrl: "https://addon.test/other" }, "unsupported"));
});

test("a listing hands out the stable handle of every source, the same one in every session", () => {
  const rows = [
    { infoHash: INFO_HASH, fileIdx: 0 },
    { url: "file://Films/Heat/Heat.mkv" },
    { url: "https://a.test/1", addonKey: "torrentio", name: "4K", behaviorHints: { filename: "Heat.1995.4K.mkv", videoSize: 8_000_000 } },
    { url: "https://b.test/2", addonKey: "torrentio", name: "1080p", externalUrl: "https://addon.test/watch" },
  ];
  const otherOwner = { userId: "user-b", sid: "owner-b", expiresAt: owner.expiresAt };
  const listed = new MediaResources(() => 0).listing([{ url: sealedFor() }, ...rows], owner).map((stream) => stream.stableKey);
  assert.equal(listed.length, rows.length + 1);
  for (const key of listed) assert.match(key, /^[mtfau]:[0-9a-f]{24}$/);
  // Another session and another account mint the same handles for the same sources, the sealed
  // one included: this is what makes a stored position usable again after a sign-in.
  const other = new MediaResources(() => 0)
    .listing([{ url: sealedFor(otherOwner) }, ...rows], otherOwner).map((stream) => stream.stableKey);
  assert.deepEqual(listed, other);
  const [byId] = new MediaResources(() => 0).listing([rows[1]!], owner);
  assert.equal(byId!.stableKey, listed[2]);
  assert.equal(byId!.stableKey, stableSourceKey({ url: "file://Films/Heat/Heat.mkv" }, "library"));
});

test("a ping keeps a row relisted after a renewed sign-in past the old deadline", () => {
  let now = 0;
  const registry = new MediaResources(() => now);
  const short = { userId: owner.userId, sid: owner.sid, expiresAt: 50 * 60_000 };
  const renewed = { ...short, expiresAt: 200 * 60_000 };
  const addon = { url: "https://provider.test/other.mkv" };
  const [row] = registry.listing([addon], short);
  now = 10 * 60_000;
  // The sign-in was renewed and the panel listed the title again: the id stays the same.
  assert.equal(registry.listing([addon], renewed)[0]!.sourceId, row!.sourceId);
  for (now = 30 * 60_000; now <= 55 * 60_000; now += 30_000) registry.keepListed(owner.sid);
  assert.equal(registry.get(row!.sourceId, owner.sid, "source").stream.url, addon.url);
});

test("a listing that started before a renewed sign-in and finished after it does not shorten the row", () => {
  let now = 0;
  const registry = new MediaResources(() => now);
  const short = { userId: owner.userId, sid: owner.sid, expiresAt: 50 * 60_000 };
  const renewed = { ...short, expiresAt: 200 * 60_000 };
  const addon = { url: "https://provider.test/other.mkv" };
  now = 10 * 60_000;
  const [row] = registry.listing([addon], renewed);
  // The older request, which read the sign-in before it was renewed, answers last.
  registry.listing([addon], short);
  for (now = 30 * 60_000; now <= 55 * 60_000; now += 30_000) registry.keepListed(owner.sid);
  assert.equal(registry.get(row!.sourceId, owner.sid, "source").stream.url, addon.url);
});

test("a ping never keeps a sealed source past the reference it was sealed with", () => {
  let now = 1_000;
  const referenceExpiry = 10_000;
  const registry = new MediaResources(() => now);
  const renewedOwner = { ...owner, expiresAt: referenceExpiry + 10 * 24 * 60 * 60 * 1000 };
  const id = registry.add({ url: sealedFor({ expiresAt: referenceExpiry }) }, renewedOwner, "source");
  now = referenceExpiry - 1;
  registry.keepListed(owner.sid);
  now = referenceExpiry;
  assert.throws(() => registry.get(id, owner.sid, "source"), { status: 410 });
});

test("a session that is playing keeps every source and subtitle it listed, so a late switch finds them", () => {
  let now = 0;
  const registry = new MediaResources(() => now);
  const otherDevice = { userId: owner.userId, sid: "owner-a-phone", expiresAt: owner.expiresAt };
  const [played, other] = registry.listing([
    { url: "https://provider.test/played.mkv" },
    { url: "https://provider.test/other.mkv", subtitles: [{ url: "https://subs.test/cs.srt", lang: "cs" }] },
  ], owner);
  const addonSubtitle = registry.add({ url: "https://subs.test/addon.srt", addonKey: "subs" }, owner, "subtitle");
  const elsewhere = registry.publicStream({ url: "https://provider.test/phone.mkv" }, otherDevice).sourceId;
  // The player pings every 30 seconds for 45 minutes.
  for (now = 30_000; now <= 45 * 60_000; now += 30_000) registry.keepListed(owner.sid);
  assert.equal(registry.get(played!.sourceId, owner.sid, "source").stream.url, "https://provider.test/played.mkv");
  assert.equal(registry.get(other!.sourceId, owner.sid, "source").stream.url, "https://provider.test/other.mkv");
  assert.equal(registry.get(other!.subtitles[0]!.subtitleId, owner.sid, "subtitle").stream.url, "https://subs.test/cs.srt");
  assert.equal(registry.get(addonSubtitle, owner.sid, "subtitle").stream.url, "https://subs.test/addon.srt");
  // Another device of the same account is not kept by this one's pings.
  assert.throws(() => registry.get(elsewhere, otherDevice.sid, "source"), { status: 410 });
  // Once the pings stop, the listing lives its usual 30 minutes and a dropped id is never revived.
  now += 31 * 60_000;
  registry.keepListed(owner.sid);
  assert.throws(() => registry.get(other!.sourceId, owner.sid, "source"), { status: 410 });
});


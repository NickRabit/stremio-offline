import assert from "node:assert/strict";
import test from "node:test";
import { AirPlayAccess } from "./airplay-access.js";
import { flushLog } from "./logger.js";
import { mediaChildPath, MediaResources } from "./media-resources.js";

function fixture() {
  let now = 1000;
  const resources = new MediaResources(() => now);
  const owner = { userId: "user", sid: "owner", expiresAt: now + 24 * 60 * 60_000 };
  const root = resources.add({ url: "https://example.test/video.mp4" }, owner, "media");
  const access = new AirPlayAccess(resources, () => now);
  access.create("playback-1", owner, root);
  const token = new URL(access.url("playback-1", `/api/media/${root}`), "http://test").searchParams.get("airplay");
  return { resources, owner, root, access, token, advance: (ms: number) => { now += ms; } };
}

test("AirPlay grants read only the selected media tree and its HLS files", () => {
  const { resources, owner, root, access, token } = fixture();
  const child = mediaChildPath(root, "https://example.test/segment.ts");
  const unrelated = resources.add({ url: "https://example.test/other" }, owner, "media");
  for (const method of ["GET", "HEAD"]) {
    for (const url of [`/api/media/${root}`, child, "/api/playback/playback-1/1/master.m3u8", "/api/playback/playback-1/1/init.mp4", "/api/playback/playback-1/1/segment_1.m4s"]) {
      assert.equal(access.authorize(method, url, token)?.owner.sid, owner.sid);
    }
  }
  for (const url of [`/api/media/${unrelated}`, "/api/settings", "/api/playback/playback-2/1/master.m3u8", "/api/playback/playback-1/preview", "/api/playback/playback-1/1/../../settings", "/api/playback/playback-1/1/file.json"]) {
    assert.equal(access.authorize("GET", url, token), undefined);
  }
  for (const method of ["POST", "DELETE", "PUT"]) assert.equal(access.authorize(method, `/api/media/${root}`, token), undefined);
  for (const invalid of [undefined, "forged", [token], {}]) assert.equal(access.authorize("GET", `/api/media/${root}`, invalid), undefined);
});

test("AirPlay grants expire and are revoked by stop and logout", () => {
  for (const invalidate of [
    (f: ReturnType<typeof fixture>) => f.access.remove("playback-1"),
    (f: ReturnType<typeof fixture>) => f.resources.revoke(f.owner.sid),
    (f: ReturnType<typeof fixture>) => f.resources.remove(f.root),
    (f: ReturnType<typeof fixture>) => f.advance(12 * 60 * 60_000),
  ]) {
    const f = fixture();
    invalidate(f);
    assert.equal(f.access.authorize("GET", `/api/media/${f.root}`, f.token), undefined);
    assert.equal(f.access.authorize("GET", "/api/playback/playback-1/1/master.m3u8", f.token), undefined);
  }
});

test("a withdrawn AirPlay grant is refused and removed while existing grants still work", () => {
  const f = fixture();
  let allowed = true;
  f.access.create("withdrawn", f.owner, f.root, () => allowed);
  const withdrawn = new URL(f.access.url("withdrawn", `/api/media/${f.root}`), "http://test").searchParams.get("airplay");
  allowed = false;
  assert.equal(f.access.authorize("GET", `/api/media/${f.root}`, withdrawn), undefined);
  allowed = true;
  assert.equal(f.access.authorize("GET", `/api/media/${f.root}`, withdrawn), undefined, "the withdrawn grant was removed");

  const ordinary = new URL(f.access.url("playback-1", `/api/media/${f.root}`), "http://test").searchParams.get("airplay");
  assert.equal(f.access.authorize("GET", `/api/media/${f.root}`, ordinary)?.owner.sid, f.owner.sid);
});

test("AirPlay grants never extend the login lifetime", () => {
  const f = fixture();
  const shortOwner = { userId: "user", sid: "short", expiresAt: 2000 };
  const root = f.resources.add({ url: "https://example.test/short" }, shortOwner, "media");
  f.access.create("short", shortOwner, root);
  const token = new URL(f.access.url("short", `/api/media/${root}`), "http://test").searchParams.get("airplay");
  f.advance(1000);
  assert.equal(f.access.authorize("GET", `/api/media/${root}`, token), undefined);
});

test("a refusal is written down, the token is not", async () => {
  const { root, access, token, advance } = fixture();
  const written: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try {
    assert.equal(access.authorize("GET", "/api/settings", token), undefined);
    advance(13 * 60 * 60_000);
    assert.equal(access.authorize("GET", `/api/media/${root}`, token), undefined);
  } finally {
    process.stdout.write = original;
    await flushLog();
  }
  const lines = written.filter((line) => line.includes("AirPlay request refused"));
  assert.equal(lines.length, 2, "both refusals reported, and for different reasons");
  assert.ok(lines.some((line) => line.includes("the grant does not cover this file")));
  assert.ok(lines.some((line) => line.includes("the grant expired")));
  for (const line of written) assert.ok(!line.includes(token!), "the AirPlay token never reaches the log");
});

test("an ordinary request carrying no AirPlay token stays out of the log", async () => {
  const { root, access } = fixture();
  const written: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try {
    for (const method of ["GET", "POST", "DELETE"]) assert.equal(access.authorize(method, `/api/media/${root}`, undefined), undefined);
  } finally {
    process.stdout.write = original;
    await flushLog();
  }
  assert.equal(written.filter((line) => line.includes("AirPlay")).length, 0);
});

test("keep shares a live TV addon grant and only addon grants count as cross-origin", () => {
  const { resources, owner, root, access, token, advance } = fixture();
  access.keep("addon-1", owner, root);
  const first = new URL(access.url("addon-1", `/api/media/${root}`), "http://test").searchParams.get("airplay");
  access.keep("addon-1", owner, root);
  const second = new URL(access.url("addon-1", `/api/media/${root}`), "http://test").searchParams.get("airplay");
  assert.equal(second, first, "a second open keeps the token the first player is using");
  assert.ok(access.authorize("GET", `/api/media/${root}`, first));
  assert.equal(access.isAddonGrant(first), true);
  assert.equal(access.isAddonGrant(token), false, "an AirPlay grant is not a TV addon grant");
  assert.equal(access.isAddonGrant("forged"), false);
  const other = resources.add({ url: "https://example.test/other.mp4" }, owner, "media");
  access.keep("addon-1", owner, other);
  const replaced = new URL(access.url("addon-1", `/api/media/${other}`), "http://test").searchParams.get("airplay");
  assert.notEqual(replaced, first, "a different resource gets its own grant");
  advance(12 * 60 * 60_000);
  assert.equal(access.isAddonGrant(replaced), false);
});

test("each player that reads the film is named in the log once, without the token, and a television is known", async (t) => {
  const { access, root, token } = fixture(), lines: string[] = [];
  const grant = access.authorize("GET", `/api/media/${root}`, token)!;
  const phone = "AppleCoreMedia/1.0.0 (iPhone; U; CPU OS 27_3 like Mac OS X; cs_cz)", television = "AppleCoreMedia/1.0.0 (Apple TV; U; CPU OS 27_2 like Mac OS X; cs_cz)";
  t.mock.method(process.stdout, "write", (text: string | Uint8Array) => { lines.push(String(text)); return true; });
  for (const agent of ["Mozilla/5.0 (iPhone)", phone, phone, undefined]) access.read(grant, agent, "/api/playback/playback-1/1/index-0.m3u8");
  assert.equal(access.television("playback-1"), undefined);
  for (const file of ["index-0.m3u8", "text-1.m3u8", "text-1.m3u8", "init.mp4", "segment_1.m4s"]) access.read(grant, television, `/api/playback/playback-1/1/${file}`);
  assert.deepEqual(access.television("playback-1"), { asked: 5, took: 1 });
  assert.equal(access.television("playback-2"), undefined);
  await flushLog();
  t.mock.restoreAll();
  const named = lines.join("").split("\n").filter((line) => line.includes("A player reads the film"));
  assert.equal(named.length, 5);
  assert.match(named[4]!, /Apple TV.*"text":"text-1"/);
  assert.ok(!named.join("").includes(token!));
});

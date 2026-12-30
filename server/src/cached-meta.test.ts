import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createCachedMeta } from "./cached-meta.js";
import { createMetaCache } from "./meta-cache.js";
import { setFetchTransport } from "./security.js";
import type { AddonRecord, MetaItem } from "./types.js";

const viewer = { id: "usr_00000001", role: "admin" as const };

const metaAddon = (): AddonRecord => ({
  key: "meta",
  manifestUrl: "https://meta.example/manifest.json",
  role: "both",
  enabled: true,
  globalSearch: true,
  addedAt: "2024-01-01T00:00:00.000Z",
  manifest: { id: "meta", name: "Meta addon", version: "1.0.0", resources: ["meta"], catalogs: [] },
  downloadSettings: { movie: { subfolder: "", layout: "structured" }, series: { subfolder: "", layout: "structured" } },
});

const answer: MetaItem = { id: "tt1", type: "movie", name: "One", description: "A film." } as MetaItem;

/** A fake addon whose `/meta` answers wait until the test releases them, so concurrent readers
 *  meet while the lookup is still in flight. */
const fakeAddon = (t: TestContext) => {
  const calls: Array<{ signal: AbortSignal | undefined; release: () => void }> = [];
  const originalFlag = process.env.ALLOW_PRIVATE_ADDONS;
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  setFetchTransport(async (url, init) => {
    assert.match(url.pathname, /\/meta\/movie\/tt1\.json$/);
    const signal = init.signal ?? undefined;
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    calls.push({ signal, release });
    await new Promise<void>((resolve, reject) => {
      void released.then(resolve);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return new Response(JSON.stringify({ meta: answer }), { headers: { "content-type": "application/json" } });
  });
  t.after(() => {
    for (const call of calls) call.release();
    setFetchTransport();
    if (originalFlag === undefined) delete process.env.ALLOW_PRIVATE_ADDONS;
    else process.env.ALLOW_PRIVATE_ADDONS = originalFlag;
  });
  return calls;
};

const lookup = () => createCachedMeta({
  cache: createMetaCache<MetaItem>({ ttlMs: 60_000, failureTtlMs: 60_000, limit: 10 }),
  addons: () => [metaAddon()],
  defaultLanguage: () => "en",
  provider: () => undefined,
  prune: async (meta) => meta,
  stale: { keep: async (_key, value) => value, get: async () => null },
  offline: () => false,
});

/** Resolves once the fake addon has been asked `count` times. */
const asked = async (calls: unknown[], count: number) => {
  while (calls.length < count) await new Promise((resolve) => setImmediate(resolve));
};

test("concurrent signalled reads of one title share a single addon /meta request", async (t) => {
  const calls = fakeAddon(t);
  const cachedMeta = lookup();
  const first = cachedMeta("movie", "tt1", "en", viewer, { artwork: true, signal: new AbortController().signal });
  const second = cachedMeta("movie", "tt1", "en", viewer, { artwork: true, signal: new AbortController().signal });
  await asked(calls, 1);
  // Give a second request every chance to start before the first one is answered.
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  for (const call of calls) call.release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a?.name, "One");
  assert.equal(b?.name, "One");
  assert.equal(calls.length, 1);
});

test("a caller that leaves stops waiting, while the shared request goes on for the other", async (t) => {
  const calls = fakeAddon(t);
  const cachedMeta = lookup();
  const leaving = new AbortController();
  const first = cachedMeta("movie", "tt1", "en", viewer, { signal: leaving.signal });
  const second = cachedMeta("movie", "tt1", "en", viewer, { signal: new AbortController().signal });
  await asked(calls, 1);
  leaving.abort();
  assert.equal(await first, null);
  assert.equal(calls[0]!.signal?.aborted ?? false, false);
  calls[0]!.release();
  assert.equal((await second)?.name, "One");
  assert.equal(calls.length, 1);
});

test("the shared request is cancelled once every caller has left, and the next reader asks again", async (t) => {
  const calls = fakeAddon(t);
  const cachedMeta = lookup();
  const one = new AbortController();
  const two = new AbortController();
  const first = cachedMeta("movie", "tt1", "en", viewer, { signal: one.signal });
  const second = cachedMeta("movie", "tt1", "en", viewer, { signal: two.signal });
  await asked(calls, 1);
  one.abort();
  assert.equal(calls[0]!.signal?.aborted ?? false, false);
  two.abort();
  assert.deepEqual(await Promise.all([first, second]), [null, null]);
  assert.equal(calls[0]!.signal?.aborted, true);

  const again = cachedMeta("movie", "tt1", "en", viewer, { signal: new AbortController().signal });
  await asked(calls, 2);
  calls[1]!.release();
  assert.equal((await again)?.name, "One");
});

test("a caller without a signal keeps the shared request going after the signalled ones leave", async (t) => {
  const calls = fakeAddon(t);
  const cachedMeta = lookup();
  const leaving = new AbortController();
  const signalled = cachedMeta("movie", "tt1", "en", viewer, { signal: leaving.signal });
  const background = cachedMeta("movie", "tt1", "en", viewer);
  await asked(calls, 1);
  leaving.abort();
  assert.equal(await signalled, null);
  assert.equal(calls[0]!.signal?.aborted ?? false, false);
  calls[0]!.release();
  assert.equal((await background)?.name, "One");
  assert.equal(calls.length, 1);
});

/** A series addon that sends its newest episodes first and says how long the answer holds. */
const growingSeries = (t: TestContext, cacheMaxAge: unknown) => {
  const originalFlag = process.env.ALLOW_PRIVATE_ADDONS;
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  let asks = 0;
  setFetchTransport(async () => {
    asks += 1;
    const videos = Array.from({ length: asks === 1 ? 2 : 5 }, (_, index) => ({ id: `s1:${index}`, title: `Part ${index}`, season: 1, episode: index + 1 }));
    return new Response(
      JSON.stringify({ meta: { id: "s1", type: "series", name: "Long", description: "A series.", videos }, ...(asks === 1 ? { cacheMaxAge } : {}) }),
      { headers: { "content-type": "application/json" } },
    );
  });
  t.after(() => {
    setFetchTransport();
    if (originalFlag === undefined) delete process.env.ALLOW_PRIVATE_ADDONS;
    else process.env.ALLOW_PRIVATE_ADDONS = originalFlag;
  });
  const clock = { now: 0 };
  const cachedMeta = createCachedMeta({
    cache: createMetaCache<MetaItem>({ ttlMs: 6 * 60 * 60_000, failureTtlMs: 60_000, limit: 10, now: () => clock.now }),
    addons: () => [metaAddon()],
    defaultLanguage: () => "en",
    provider: () => undefined,
    prune: async (meta) => meta,
    stale: { keep: async (_key, value) => value, get: async () => null },
    offline: () => false,
  });
  return { clock, asks: () => asks, count: async () => (await cachedMeta("series", "s1", "en", viewer, { artwork: true }))?.videos?.length };
};

test("an addon still reading a long series is asked again once its answer has run out", async (t) => {
  const series = growingSeries(t, 60);
  assert.equal(await series.count(), 2);
  series.clock.now = 59_000;
  assert.equal(await series.count(), 2);
  series.clock.now = 61_000;
  assert.equal(await series.count(), 5);
  // The whole list says nothing about its time and is kept for the usual one.
  series.clock.now += 5 * 60 * 60_000;
  assert.equal(await series.count(), 5);
  assert.equal(series.asks(), 2);
});

test("an answer said to hold for no time is still kept for a minute", async (t) => {
  const series = growingSeries(t, 0);
  await series.count();
  series.clock.now = 59_000;
  await series.count();
  assert.equal(series.asks(), 1);
});

test("a time longer than the usual one, or one that is not a number, changes nothing", async (t) => {
  for (const cacheMaxAge of [7 * 24 * 60 * 60, "60", null, -1]) {
    const series = growingSeries(t, cacheMaxAge);
    await series.count();
    series.clock.now = 5 * 60 * 60_000;
    await series.count();
    assert.equal(series.asks(), 1, String(cacheMaxAge));
    series.clock.now = 6 * 60 * 60_000 + 1;
    await series.count();
    assert.equal(series.asks(), 2, String(cacheMaxAge));
  }
});

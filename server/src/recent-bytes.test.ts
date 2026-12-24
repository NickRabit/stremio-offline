import assert from "node:assert/strict";
import test from "node:test";
import { RecentBytes } from "./recent-bytes.js";

test("a download is shared while it runs and for a minute after, and a failure is not", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const recent = new RecentBytes();
  let loads = 0;
  const load = async () => { loads += 1; return Buffer.from(String(loads)); };
  const [one, two] = await Promise.all([recent.get("a", load), recent.get("a", load)]);
  assert.equal(one, two);
  await recent.get("a", load);
  assert.equal(loads, 1);
  t.mock.timers.tick(60_000);
  assert.equal(String(await recent.get("a", load)), "2");

  await assert.rejects(recent.get("b", async () => { throw new Error("gone"); }));
  assert.equal(String(await recent.get("b", load)), "3");
});

test("it holds a limited number of them", async () => {
  const recent = new RecentBytes(60_000, 2);
  let loads = 0;
  const load = async () => { loads += 1; return Buffer.alloc(1); };
  for (const key of ["a", "b", "c"]) await recent.get(key, load);
  await recent.get("c", load);
  assert.equal(loads, 3);
  await recent.get("a", load);
  assert.equal(loads, 4);
});

test("one that made room for another leaves no timer holding its bytes", async (t) => {
  let running = 0;
  const start = globalThis.setTimeout;
  const stop = globalThis.clearTimeout;
  t.mock.method(globalThis, "setTimeout", ((...args: Parameters<typeof start>) => { running += 1; return start(...args); }) as typeof start);
  t.mock.method(globalThis, "clearTimeout", ((timer: NodeJS.Timeout | undefined) => { if (timer) running -= 1; stop(timer); }) as typeof stop);
  const recent = new RecentBytes(60_000, 2);
  for (let index = 0; index < 20; index += 1) await recent.get(String(index), async () => Buffer.alloc(1));
  assert.equal(running, 2);
});

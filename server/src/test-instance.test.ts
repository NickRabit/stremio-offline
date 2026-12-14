import assert from "node:assert/strict";
import test from "node:test";
import type { NotificationTransport } from "./notifications/sender.js";
import { heldTransports, testInstance } from "./test-instance.js";

test("held transports never call the real one", async () => {
  let sent = 0;
  const real: NotificationTransport = { wake: true, send: async () => { sent += 1; return { ok: true }; } };
  const held = heldTransports({ push: real, ntfy: real });
  const destination = {} as Parameters<NotificationTransport["send"]>[0];
  const message = {} as Parameters<NotificationTransport["send"]>[1];
  const push = await held.push.send(destination, message);
  const ntfy = await held.ntfy.send(destination, message);
  assert.equal(sent, 0);
  assert.deepEqual([push.ok, ntfy.ok], [false, false]);
  assert.equal(push.ok === false && push.retry, false, "a held message is not retried");
  assert.equal(held.push.wake, true);
});

test("only TEST_INSTANCE=1 turns the test instance on", () => {
  const before = process.env.TEST_INSTANCE;
  try {
    for (const [value, expected] of [["1", true], ["0", false], ["true", false], [undefined, false]] as const) {
      if (value === undefined) delete process.env.TEST_INSTANCE;
      else process.env.TEST_INSTANCE = value;
      assert.equal(testInstance(), expected, String(value));
    }
  } finally {
    if (before === undefined) delete process.env.TEST_INSTANCE;
    else process.env.TEST_INSTANCE = before;
  }
});

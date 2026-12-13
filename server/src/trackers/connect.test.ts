import assert from "node:assert/strict";
import test from "node:test";
import { TrackerConnect } from "./connect.js";
import type { TraktClient } from "./trakt-client.js";
import type { TrackerTokens } from "./types.js";

const tokens: TrackerTokens = {
  accessToken: "access",
  refreshToken: "refresh",
  expiresAt: "2027-01-01T00:00:00.000Z",
};

interface Timer {
  fn: () => void;
  ms: number;
}

function fixture(
  answers: Array<Awaited<ReturnType<TraktClient["deviceToken"]>>> = [],
  complete: () => Promise<string> = async () => "ada",
) {
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  let timers: Timer[] = [];
  let completions = 0;
  let polls = 0;
  const signals: AbortSignal[] = [];
  const client = {
    deviceCode: async (signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      return {
        deviceCode: `device-${signals.length}`,
        userCode: `CODE-${signals.length}`,
        verificationUrl: `https://trakt.example/${signals.length}`,
        expiresIn: 300,
        interval: 5,
      };
    },
    deviceToken: async () => {
      polls += 1;
      const answer = answers.shift();
      if (!answer) return { status: "pending" as const };
      return answer;
    },
  } as unknown as TraktClient;
  const connect = new TrackerConnect({
    client,
    complete: async () => {
      completions += 1;
      return complete();
    },
    clock: () => now,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return undefined;
    },
  });
  return {
    connect,
    answers,
    signals,
    completions: () => completions,
    polls: () => polls,
    now: () => now,
    timers: () => [...timers],
    async advance(ms: number) {
      now += ms;
      const due = timers;
      timers = [];
      for (const timer of due) timer.fn();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

test("the server polls a device code, completes it once and keeps the linked status", async () => {
  const state = fixture([{ status: "ok", tokens }]);
  const pending = await state.connect.start("usr_1");
  assert.deepEqual(pending, {
    status: "pending",
    userCode: "CODE-1",
    verificationUrl: "https://trakt.example/1",
    expiresAt: "2026-01-01T00:05:00.000Z",
  });
  assert.equal(state.timers()[0]?.ms, 5_000);
  await state.advance(5_000);
  assert.equal(state.polls(), 1);
  assert.equal(state.completions(), 1);
  assert.deepEqual(state.connect.status("usr_1"), { status: "linked", serviceUserName: "ada" });
  await state.advance(5 * 60_000);
  assert.deepEqual(state.connect.status("usr_1"), { status: "none" });
});

test("slow-down adds five seconds to every following poll", async () => {
  const state = fixture([
    { status: "slow-down" },
    { status: "pending" },
    { status: "denied" },
  ]);
  await state.connect.start("usr_1");
  await state.advance(5_000);
  assert.equal(state.timers()[0]?.ms, 10_000);
  await state.advance(10_000);
  assert.equal(state.timers()[0]?.ms, 10_000);
  await state.advance(10_000);
  assert.deepEqual(state.connect.status("usr_1"), { status: "denied" });
});

test("denied and expired answers end polling", async () => {
  const denied = fixture([{ status: "denied" }]);
  await denied.connect.start("usr_1");
  await denied.advance(5_000);
  assert.deepEqual(denied.connect.status("usr_1"), { status: "denied" });
  assert.equal(denied.timers().length, 0);

  const expired = fixture([{ status: "expired" }]);
  await expired.connect.start("usr_1");
  await expired.advance(5_000);
  assert.deepEqual(expired.connect.status("usr_1"), { status: "expired" });
  assert.equal(expired.timers().length, 0);
});

test("a completion failure ends as failed", async () => {
  const state = fixture([{ status: "ok", tokens }], async () => {
    throw Object.assign(new Error("not eligible"), { code: "account-inactive" });
  });
  await state.connect.start("usr_1");
  await state.advance(5_000);
  assert.deepEqual(state.connect.status("usr_1"), { status: "failed", code: "account-inactive" });
});

test("a second start replaces the first pending code", async () => {
  const state = fixture([{ status: "ok", tokens }]);
  await state.connect.start("usr_1");
  assert.equal(state.signals[0]?.aborted, false);
  await state.connect.start("usr_1");
  assert.equal(state.signals[0]?.aborted, true);
  assert.equal(state.signals[1]?.aborted, false);
  await state.advance(5_000);
  assert.equal(state.polls(), 1);
});

test("at most twenty accounts can have pending codes", async () => {
  const state = fixture();
  for (let index = 0; index < 20; index += 1) await state.connect.start(`usr_${index}`);
  await assert.rejects(state.connect.start("usr_20"), {
    status: 429,
    messageKey: "err.trackerBusy",
  });
  state.connect.stop();
});

test("concurrent starts cannot exceed the pending-code cap", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const client = {
    deviceCode: async () => {
      await blocked;
      return {
        deviceCode: "device",
        userCode: "CODE",
        verificationUrl: "https://trakt.example/device",
        expiresIn: 300,
        interval: 5,
      };
    },
  } as unknown as TraktClient;
  const connect = new TrackerConnect({
    client,
    complete: async () => "ada",
    setTimer: () => undefined,
  });
  const starts = Array.from({ length: 21 }, (_, index) => connect.start(`usr_${index}`));
  await assert.rejects(starts[20]!, { status: 429, messageKey: "err.trackerBusy" });
  release();
  await Promise.all(starts.slice(0, 20));
  connect.stop();
});

test("cancel and stop abort pending codes and their later timers", async () => {
  const state = fixture();
  await state.connect.start("usr_1");
  const first = state.signals[0]!;
  state.connect.cancel("usr_1");
  assert.equal(first.aborted, true);
  assert.deepEqual(state.connect.status("usr_1"), { status: "none" });
  await state.advance(5_000);
  assert.equal(state.polls(), 0);

  await state.connect.start("usr_2");
  const second = state.signals[1]!;
  state.connect.stop();
  assert.equal(second.aborted, true);
  assert.deepEqual(state.connect.status("usr_2"), { status: "none" });
  await state.advance(5_000);
  assert.equal(state.polls(), 0);
});

test("a newer start aborts the older request and the older caller gets a real error", async () => {
  const signals: AbortSignal[] = [];
  const client = {
    deviceCode: (signal?: AbortSignal) => {
      signals.push(signal!);
      if (signals.length === 1) {
        return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
      }
      return Promise.resolve({
        deviceCode: "device-2",
        userCode: "CODE-2",
        verificationUrl: "https://trakt.example/2",
        expiresIn: 300,
        interval: 5,
      });
    },
  } as unknown as TraktClient;
  const connect = new TrackerConnect({ client, complete: async () => "ada", setTimer: () => undefined });
  const first = connect.start("usr_1");
  const second = connect.start("usr_1");
  await assert.rejects(first, { status: 409, messageKey: "err.trackerReplaced" });
  assert.equal(signals[0]!.aborted, true);
  assert.equal((await second).status, "pending");
  assert.equal(connect.status("usr_1").status, "pending");
  connect.stop();
});

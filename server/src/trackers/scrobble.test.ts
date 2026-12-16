import assert from "node:assert/strict";
import test from "node:test";
import { LifecycleGate } from "./lifecycle-gate.js";
import type { TrackerLinkStore } from "./link-store.js";
import { TrackerScrobbler, type ScrobbleReport } from "./scrobble.js";
import { TraktError, type TraktClient } from "./trakt-client.js";
import type { OutboxEntry, TrackerLink, TrackerTokens } from "./types.js";

const USER = "usr_00000001";
const START = Date.parse("2026-12-15T00:00:00.000Z");
const EXPIRES = "2099-01-01T00:00:00.000Z";

interface Call {
  accessToken: string;
  action: "start" | "pause";
  item: {
    kind: "movie" | "episode";
    ids: OutboxEntry["ids"];
    season: number;
    episode: number;
    title?: string;
    year?: number;
  };
  progress: number;
  at: number;
}

interface FakeTimer {
  id: number;
  due: number;
  fn: () => void;
  active: boolean;
}

function report(overrides: Partial<ScrobbleReport> = {}): ScrobbleReport {
  return {
    key: "movie:tt1",
    kind: "movie",
    titleId: "tt1",
    aliases: [],
    season: 0,
    episode: 0,
    title: "Heat",
    position: 10,
    duration: 1_000,
    final: false,
    finished: false,
    ...overrides,
  };
}

function harness(options: {
  linked?: boolean;
  active?: boolean;
  scrobble?: (call: Call, index: number) => Promise<void> | void;
  tokens?: (tokens: TrackerTokens) => Promise<TrackerTokens> | TrackerTokens;
} = {}) {
  let now = START;
  let nextTimer = 0;
  const timers: FakeTimer[] = [];
  const calls: Call[] = [];
  const stateWrites: string[] = [];
  const active = { value: options.active ?? true };
  const tokens: TrackerTokens = {
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: EXPIRES,
  };
  let link: TrackerLink | undefined = options.linked === false ? undefined : {
    userId: USER,
    provider: "trakt",
    serviceUserId: "trakt-user",
    serviceUserName: "ada",
    secretRef: "secret",
    expiresAt: EXPIRES,
    state: "ok",
    linkedAt: "2026-01-01T00:00:00.000Z",
  };

  const setTimer = (fn: () => void, ms: number) => {
    const timer: FakeTimer = { id: ++nextTimer, due: now + Math.max(0, ms), fn, active: true };
    timers.push(timer);
    return {
      cancel() {
        timer.active = false;
      },
    };
  };
  const settle = async () => {
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
  };
  const advance = async (ms: number) => {
    const target = now + ms;
    for (let iterations = 0; ; iterations += 1) {
      if (iterations > 10_000) throw new Error("Fake timer loop did not settle.");
      await settle();
      const next = timers
        .filter((timer) => timer.active && timer.due <= target)
        .sort((left, right) => left.due - right.due || left.id - right.id)[0];
      if (!next) break;
      now = next.due;
      next.active = false;
      next.fn();
    }
    now = target;
    await settle();
  };

  const links = {
    link: () => link ? { ...link } : undefined,
    tokens: async () => {
      const value = await options.tokens?.({ ...tokens });
      return { ...(value ?? tokens) };
    },
    replaceTokens: async (_userId: string, _provider: "trakt", value: TrackerTokens) => {
      tokens.accessToken = value.accessToken;
      tokens.refreshToken = value.refreshToken;
      tokens.expiresAt = value.expiresAt;
      link = link ? { ...link, expiresAt: value.expiresAt } : undefined;
    },
    setState: async (_userId: string, _provider: "trakt", state: TrackerLink["state"]) => {
      if (link) link = { ...link, state };
      stateWrites.push(state);
    },
  } as unknown as TrackerLinkStore;
  const client: Pick<TraktClient, "scrobble" | "refresh"> = {
    scrobble: async (accessToken, action, item, progress) => {
      const call = { accessToken, action, item, progress, at: now };
      calls.push(call);
      await options.scrobble?.(call, calls.length);
    },
    refresh: async () => ({ ...tokens }),
  };
  const scrobbler = new TrackerScrobbler({
    links,
    client,
    gate: new LifecycleGate(),
    accountActive: () => active.value,
    clock: () => now,
    setTimer,
  });
  return {
    scrobbler,
    calls,
    stateWrites,
    active,
    get link() { return link; },
    setLink(value: TrackerLink | undefined) { link = value; },
    now: () => now,
    advance,
    send(overrides: Partial<ScrobbleReport> = {}) {
      scrobbler.report(USER, report(overrides));
    },
  };
}

test("the first advancing report starts the episode once and later reports do not repeat it", async () => {
  const fixture = harness();
  const episode = {
    key: "series:tt2:2:3",
    kind: "episode",
    titleId: "tt2",
    aliases: ["tmdb:20"],
    season: 2,
    episode: 3,
    title: "Show · Episode",
  } as const;
  fixture.send({
    ...episode,
    position: 100,
  });
  await fixture.advance(0);

  assert.deepEqual(fixture.calls, [{
    accessToken: "access",
    action: "start",
    item: {
      kind: "episode",
      ids: { imdb: "tt2", tmdb: 20 },
      season: 2,
      episode: 3,
      title: "Show · Episode",
    },
    progress: 10,
    at: START,
  }]);

  await fixture.advance(1_000);
  fixture.send({ ...episode, position: 110 });
  await fixture.advance(0);
  await fixture.advance(1_000);
  fixture.send({ ...episode, position: 120 });
  await fixture.advance(0);
  assert.deepEqual(fixture.calls.map((call) => [call.action, call.progress, call.at - START]), [
    ["start", 10, 0],
  ]);
});

test("repeated paused reports make one pause and a later advance starts again", async () => {
  const fixture = harness();
  fixture.send({ position: 10 });
  await fixture.advance(0);
  await fixture.advance(1_000);
  fixture.send({ position: 10 });
  await fixture.advance(0);
  fixture.send({ position: 10 });
  await fixture.advance(1_000);

  assert.deepEqual(fixture.calls.map((call) => call.action), ["start", "pause"]);

  await fixture.advance(9_000);
  fixture.send({ position: 20 });
  await fixture.advance(0);
  assert.deepEqual(fixture.calls.map((call) => call.action), ["start", "pause", "start"]);
});

test("seeking while paused does not send a start", async () => {
  const fixture = harness();
  fixture.send({ position: 100 });
  await fixture.advance(0);
  await fixture.advance(1_000);
  fixture.send({ position: 100 });
  await fixture.advance(0);
  await fixture.advance(1_000);
  fixture.send({ position: 600 });
  await fixture.advance(0);

  assert.deepEqual(fixture.calls.map((call) => call.action), ["start", "pause"]);
});

test("a paused seek followed by normal playback starts again", async () => {
  const fixture = harness();
  fixture.send({ position: 100 });
  await fixture.advance(0);
  await fixture.advance(1_000);
  fixture.send({ position: 100 });
  await fixture.advance(0);
  await fixture.advance(1_000);
  fixture.send({ position: 600 });
  await fixture.advance(0);
  await fixture.advance(10_000);
  fixture.send({ position: 610 });
  await fixture.advance(0);

  assert.deepEqual(fixture.calls.map((call) => [call.action, call.progress]), [
    ["start", 10],
    ["pause", 10],
    ["start", 61],
  ]);
});

test("an idle playing session pauses after 45 seconds without a report", async () => {
  const fixture = harness();
  fixture.send();
  await fixture.advance(0);
  await fixture.advance(45_000);

  assert.deepEqual(fixture.calls.map((call) => [call.action, call.at]), [
    ["start", START],
    ["pause", START + 45_000],
  ]);

  const rearmed = harness();
  rearmed.send({ position: 10 });
  await rearmed.advance(0);
  await rearmed.advance(30_000);
  rearmed.send({ position: 40 });
  await rearmed.advance(44_999);
  assert.equal(rearmed.calls.length, 1);
  await rearmed.advance(1);
  assert.deepEqual(rearmed.calls.map((call) => call.action), ["start", "pause"]);
});

test("a session below 1 percent never sends start, pause or close", async () => {
  const fixture = harness();
  fixture.send({ position: 10, duration: 7_200 });
  await fixture.advance(0);
  await fixture.advance(10_000);
  fixture.send({ position: 20, duration: 7_200 });
  await fixture.advance(0);
  await fixture.advance(45_000);
  fixture.send({ position: 20, duration: 7_200, final: true });
  await fixture.advance(60_000);

  assert.deepEqual(fixture.calls, []);
});

test("a session starts once an advancing report reaches 1 percent", async () => {
  const fixture = harness();
  fixture.send({ position: 10, duration: 7_200 });
  await fixture.advance(0);
  await fixture.advance(10_000);
  fixture.send({ position: 80, duration: 7_200 });
  await fixture.advance(0);

  assert.deepEqual(fixture.calls.map((call) => [call.action, call.progress]), [
    ["start", 80 / 7_200 * 100],
  ]);
});

test("a close below 1 percent after a sent start pauses at the last sendable progress", async () => {
  const fixture = harness();
  const progress = 600 / 7_200 * 100;
  fixture.send({ position: 600, duration: 7_200 });
  await fixture.advance(0);
  fixture.send({ position: 20, duration: 7_200, final: true });
  await fixture.advance(1_000);

  assert.deepEqual(fixture.calls.map((call) => [call.action, call.progress]), [
    ["start", progress],
    ["pause", progress],
  ]);
});

test("a close below 1 percent while the start is pending pauses after it settles", async () => {
  let releaseStart!: () => void;
  let enteredStart!: () => void;
  const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
  const atStart = new Promise<void>((resolve) => { enteredStart = resolve; });
  const fixture = harness({
    scrobble: async () => {
      enteredStart();
      await startGate;
    },
  });
  const progress = 600 / 7_200 * 100;
  fixture.send({ position: 600, duration: 7_200 });
  const advancing = fixture.advance(0);
  await atStart;
  fixture.send({ position: 20, duration: 7_200, final: true });
  releaseStart();
  await advancing;
  await fixture.advance(1_000);

  assert.deepEqual(fixture.calls.map((call) => [call.action, call.progress]), [
    ["start", progress],
    ["pause", progress],
  ]);
});

test("a below 1 percent report after a start pauses, then advancing playback starts again", async () => {
  const fixture = harness();
  const started = 600 / 7_200 * 100;
  fixture.send({ position: 600, duration: 7_200 });
  await fixture.advance(0);
  await fixture.advance(1_000);
  fixture.send({ position: 20, duration: 7_200 });
  await fixture.advance(0);
  // Regular reports every ten seconds play on from 20 s; nothing goes out below 1 %.
  for (let position = 30; position <= 80; position += 10) {
    await fixture.advance(10_000);
    fixture.send({ position, duration: 7_200 });
    await fixture.advance(0);
  }

  assert.deepEqual(fixture.calls.map((call) => [call.action, call.progress]), [
    ["start", started],
    ["pause", started],
    ["start", 80 / 7_200 * 100],
  ]);
});

test("D-pad seek steps while paused and the first report after a long pause send nothing", async () => {
  const fixture = harness();
  fixture.send({ position: 100 });
  await fixture.advance(0);
  await fixture.advance(46_000);
  assert.deepEqual(fixture.calls.map((call) => call.action), ["start", "pause"]);

  fixture.send({ position: 130 });
  await fixture.advance(1_000);
  fixture.send({ position: 140 });
  await fixture.advance(1_000);
  fixture.send({ position: 150 });
  await fixture.advance(0);
  await fixture.advance(300_000);
  fixture.send({ position: 160 });
  await fixture.advance(0);
  assert.deepEqual(fixture.calls.map((call) => call.action), ["start", "pause"]);

  await fixture.advance(10_000);
  fixture.send({ position: 170 });
  await fixture.advance(0);
  assert.deepEqual(fixture.calls.map((call) => call.action), ["start", "pause", "start"]);
});

test("a ten minute forward seek sends another start with the new progress", async () => {
  const fixture = harness();
  fixture.send({ position: 10 });
  await fixture.advance(0);
  await fixture.advance(10_000);
  fixture.send({ position: 610 });
  await fixture.advance(0);

  assert.deepEqual(fixture.calls.map((call) => [call.action, call.progress]), [
    ["start", 1],
    ["start", 61],
  ]);
});

test("a final unfinished report pauses once, while a finished report makes no live call", async () => {
  const unfinished = harness();
  unfinished.send({ position: 10 });
  await unfinished.advance(0);
  unfinished.send({ position: 20, final: true, finished: false });
  await unfinished.advance(1_000);
  await unfinished.advance(45_000);
  assert.deepEqual(unfinished.calls.map((call) => [call.action, call.progress]), [
    ["start", 1],
    ["pause", 2],
  ]);

  const finished = harness();
  finished.send({ position: 10 });
  await finished.advance(0);
  finished.send({ position: 950, final: true, finished: true });
  await finished.advance(60_000);
  assert.deepEqual(finished.calls.map((call) => call.action), ["start"]);
});

test("an unfinished close during token lookup skips the queued start", async () => {
  let releaseTokens!: () => void;
  let enteredTokens!: () => void;
  const tokensGate = new Promise<void>((resolve) => { releaseTokens = resolve; });
  const atTokens = new Promise<void>((resolve) => { enteredTokens = resolve; });
  const fixture = harness({
    tokens: async () => {
      enteredTokens();
      await tokensGate;
      return { accessToken: "access", refreshToken: "refresh", expiresAt: EXPIRES };
    },
  });
  fixture.send({ position: 550, duration: 1_000 });
  const advancing = fixture.advance(0);
  await atTokens;
  fixture.send({ position: 550, duration: 1_000, final: true });
  releaseTokens();
  await advancing;
  await fixture.advance(1_000);

  assert.deepEqual(fixture.calls, []);
});

test("an unfinished close during a posted start pauses after it settles", async () => {
  let releaseStart!: () => void;
  let enteredStart!: () => void;
  const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
  const atStart = new Promise<void>((resolve) => { enteredStart = resolve; });
  const fixture = harness({
    scrobble: async () => {
      enteredStart();
      await startGate;
    },
  });
  fixture.send({ position: 550, duration: 1_000 });
  const advancing = fixture.advance(0);
  await atStart;
  fixture.send({ position: 550, duration: 1_000, final: true });
  releaseStart();
  await advancing;
  await fixture.advance(1_000);

  assert.deepEqual(fixture.calls.map((call) => [call.action, call.progress]), [
    ["start", 550 / 1_000 * 100],
    ["pause", 550 / 1_000 * 100],
  ]);
});

test("a finished close during a posted start leaves only that start", async () => {
  let releaseStart!: () => void;
  let enteredStart!: () => void;
  const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
  const atStart = new Promise<void>((resolve) => { enteredStart = resolve; });
  const fixture = harness({
    scrobble: async () => {
      enteredStart();
      await startGate;
    },
  });
  fixture.send({ position: 550, duration: 1_000 });
  const advancing = fixture.advance(0);
  await atStart;
  fixture.send({ position: 950, duration: 1_000, final: true, finished: true });
  releaseStart();
  await advancing;
  await fixture.advance(60_000);

  assert.deepEqual(fixture.calls.map((call) => call.action), ["start"]);
});

test("two sessions send one second apart in report order", async () => {
  const fixture = harness();
  fixture.send({ key: "movie:tt1", titleId: "tt1" });
  fixture.send({ key: "movie:tt2", titleId: "tt2" });
  await fixture.advance(0);
  await fixture.advance(999);
  assert.equal(fixture.calls.length, 1);
  await fixture.advance(1);

  assert.deepEqual(fixture.calls.map((call) => [call.item.ids.imdb, call.at - START]), [
    ["tt1", 0],
    ["tt2", 1_000],
  ]);
});

test("ten state flips within one second coalesce to the last wanted state", async () => {
  const fixture = harness();
  fixture.send({ position: 10 });
  await fixture.advance(0);
  await fixture.advance(1_000);
  let position = 10;
  for (let index = 0; index < 10; index += 1) {
    if (index % 2 === 0) position += 10;
    fixture.send({ position });
  }
  await fixture.advance(0);

  assert.deepEqual(fixture.calls.map((call) => call.action), ["start", "pause"]);
  assert.equal(fixture.calls[1]?.progress, 6);
});

test("unauthorized marks the link and stops further calls", async () => {
  const fixture = harness({
    scrobble: () => {
      throw new TraktError(401, "unauthorized");
    },
  });
  fixture.send();
  await fixture.advance(0);

  assert.equal(fixture.link?.state, "needs-sign-in");
  assert.deepEqual(fixture.stateWrites, ["needs-sign-in"]);
  fixture.send({ position: 20 });
  await fixture.advance(60_000);
  assert.equal(fixture.calls.length, 1);
});

test("a rate limit waits the retry period and then sends the latest wanted state", async () => {
  const fixture = harness({
    scrobble: (_call, index) => {
      if (index === 1) throw new TraktError(429, "rate", 30_000);
    },
  });
  fixture.send({ position: 10 });
  await fixture.advance(0);
  await fixture.advance(10_000);
  fixture.send({ position: 20 });
  await fixture.advance(5_000);
  fixture.send({ position: 20 });
  await fixture.advance(14_999);
  assert.equal(fixture.calls.length, 1);
  await fixture.advance(1);

  assert.deepEqual(fixture.calls.map((call) => [call.action, call.progress, call.at - START]), [
    ["start", 1, 0],
    ["pause", 2, 30_000],
  ]);
});

test("a rejected change is dropped and never retried", async () => {
  const fixture = harness({
    scrobble: (_call, index) => {
      if (index === 1) throw new TraktError(422, "rejected");
    },
  });
  fixture.send({ position: 10 });
  await fixture.advance(0);
  await fixture.advance(5_000);
  fixture.send({ position: 20 });
  await fixture.advance(5_000);

  assert.deepEqual(fixture.calls.map((call) => [call.action, call.progress]), [["start", 1]]);
});

test("a title without an IMDb or TMDB id is ignored", async () => {
  const fixture = harness();
  fixture.send({ key: "file:Films/local.mkv", titleId: "local:Films/local.mkv" });
  await fixture.advance(60_000);
  assert.equal(fixture.calls.length, 0);
});

test("an unlinked or inactive account gets no calls", async () => {
  const unlinked = harness({ linked: false });
  unlinked.send();
  await unlinked.advance(60_000);
  assert.equal(unlinked.calls.length, 0);

  const inactive = harness({ active: false });
  inactive.send();
  await inactive.advance(60_000);
  assert.equal(inactive.calls.length, 0);
});

test("forget and stop cancel the idle timer", async () => {
  const forgotten = harness();
  forgotten.send();
  await forgotten.advance(0);
  forgotten.scrobbler.forget(USER);
  await forgotten.advance(60_000);
  assert.equal(forgotten.calls.length, 1);

  const stopped = harness();
  stopped.send();
  await stopped.advance(0);
  stopped.scrobbler.stop();
  stopped.send({ position: 20 });
  await stopped.advance(60_000);
  assert.equal(stopped.calls.length, 1);
});

test("the 201st session evicts the least recently reported one", async () => {
  const fixture = harness();
  for (let index = 0; index < 200; index += 1) {
    fixture.send({
      key: `movie:tt${index}`,
      titleId: `tt${index}`,
      title: `Film ${index}`,
    });
  }
  fixture.send({ key: "movie:tt0", titleId: "tt0", title: "Film 0" });
  fixture.send({ key: "movie:tt200", titleId: "tt200", title: "Film 200" });
  await fixture.advance(0);

  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.calls[0]?.item.ids.imdb, "tt2");
});

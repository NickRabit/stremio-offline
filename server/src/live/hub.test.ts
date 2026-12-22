import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { LiveHub, type LiveOwner, type LiveSink } from "./hub.js";
import type { LiveState } from "./messages.js";

const TV: LiveOwner = { userId: "usr_1", sid: "tv-session" };
const PHONE: LiveOwner = { userId: "usr_1", sid: "phone-session" };
const STRANGER: LiveOwner = { userId: "usr_2", sid: "other-session" };
const playing: LiveState = {
  playId: "play-0001", phase: "playing", title: "Night Harbour", position: 60, duration: 600, speed: 1, audio: [], subtitles: [],
};

class Sink implements LiveSink {
  events: Array<{ event: string; data: any }> = [];
  raw: string[] = [];
  ended = false;
  destroyed = false;
  backlog = 0;
  onEvent?: (event: string, data: any) => void;
  write(chunk: string) {
    this.raw.push(chunk);
    const match = /^event: (.+)\ndata: (.+)\n\n$/.exec(chunk);
    if (!match) return;
    const entry = { event: match[1]!, data: JSON.parse(match[2]!) };
    this.events.push(entry);
    this.onEvent?.(entry.event, entry.data);
  }
  end() { this.ended = true; }
  destroy() { this.destroyed = true; }
  buffered() { return this.backlog; }
  last(event: string) { return this.events.filter((entry) => entry.event === event).at(-1)?.data; }
}

const setup = (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const hub = new LiveHub();
  t.after(() => hub.close());
  const television = (owner = TV, current = () => true) => {
    const sink = new Sink();
    const close = hub.open({ owner, sink, current, receiver: "tv-1" });
    return { sink, close: close! };
  };
  const phone = (owner = PHONE) => {
    const sink = new Sink();
    const close = hub.open({ owner, sink, current: () => true, watch: "tv-1" });
    return { sink, close: close! };
  };
  const answering = (sink: Sink, result: "here" | "accepted" | "busy" | "refused", state: LiveState | null = null) => {
    sink.onEvent = (event, data) => {
      if (event === "probe") hub.reply(TV, "tv-1", { id: data.id, result: "here", state });
      if (event === "play" || event === "command") hub.reply(TV, "tv-1", { id: data.id, result, state });
    };
  };
  return { hub, television, phone, answering };
};
const play = { commandId: "command-1", title: { kind: "file" as const, path: "Films/Heat.mkv" } };

test("a command reaches the television of the same account and its answer comes back", async (t) => {
  const { hub, television, answering } = setup(t);
  const { sink } = television();
  answering(sink, "accepted", playing);
  assert.equal(await hub.play("usr_1", "tv-1", play, "Kitchen phone"), "accepted");
  assert.deepEqual(sink.last("play"), { id: "command-1", title: play.title, from: "Kitchen phone" });
  answering(sink, "busy");
  assert.equal(await hub.play("usr_1", "tv-1", { ...play, commandId: "command-2" }, null), "busy");
});

test("another account neither reaches the television nor sees what it plays", async (t) => {
  const { hub, television, phone, answering } = setup(t);
  const { sink } = television();
  answering(sink, "accepted", playing);
  hub.report(TV, "tv-1", playing);
  assert.equal(await hub.play("usr_2", "tv-1", play, null), "unreachable");
  assert.equal(sink.last("play"), undefined);
  assert.deepEqual(phone(STRANGER).sink.last("target"), { reachable: false, state: null, ageMs: 0 });
  assert.equal(hub.report(STRANGER, "tv-1", playing), false);
  assert.equal(hub.reply({ ...TV, sid: "phone-session" }, "tv-1", { id: "x", result: "here", state: null }), false);
});

test("a television that does not answer is unreachable, and its dead stream is closed", async (t) => {
  const { hub, television } = setup(t);
  const { sink } = television();
  const answer = hub.play("usr_1", "tv-1", play, null);
  t.mock.timers.tick(5_000);
  assert.equal(await answer, "unreachable");
  assert.equal(sink.ended, true);
  assert.equal(hub.size().receivers, 0);
});

test("the list says who answers now, and a slow answer costs the television nothing but its place", async (t) => {
  const { hub, television, answering } = setup(t);
  const { sink } = television();
  answering(sink, "accepted", playing);
  const seen = await hub.probe("usr_1", ["tv-1", "tv-2"]);
  assert.equal(seen.get("tv-1")?.reachable, true);
  assert.equal(seen.get("tv-1")?.state?.title, "Night Harbour");
  assert.equal(seen.get("tv-2")?.reachable, false);
  delete sink.onEvent;
  const silent = hub.probe("usr_1", ["tv-1"]);
  t.mock.timers.tick(1_500);
  assert.equal((await silent).get("tv-1")?.reachable, false);
  assert.equal(sink.ended, false);
});

test("the television learns when the first watcher comes and the last one leaves", (t) => {
  const { television, phone } = setup(t);
  const { sink } = television();
  assert.deepEqual(sink.last("watched"), { on: false });
  const first = phone();
  const second = phone({ ...PHONE, sid: "tablet-session" });
  assert.deepEqual(sink.last("watched"), { on: true });
  first.close();
  assert.deepEqual(sink.last("watched"), { on: true });
  second.close();
  assert.deepEqual(sink.last("watched"), { on: false });
});

test("a phone sees the state at once, every change, its age, and the television leaving", (t) => {
  const { hub, television, phone } = setup(t);
  const { close } = television();
  hub.report(TV, "tv-1", playing);
  t.mock.timers.tick(4_000);
  const { sink } = phone();
  assert.deepEqual(sink.last("target"), { reachable: true, state: playing, ageMs: 4_000 });
  hub.report(TV, "tv-1", { ...playing, phase: "paused" });
  assert.equal(sink.last("target").state.phase, "paused");
  close();
  assert.equal(sink.last("target").reachable, false);
});

test("a television that came back is not said to play nothing before it says so itself", (t) => {
  const { hub, television, phone } = setup(t);
  const first = television();
  hub.report(TV, "tv-1", playing);
  const { sink } = phone();
  first.close();
  television();
  assert.equal(sink.last("target").reachable, false);
  hub.report(TV, "tv-1", playing);
  assert.deepEqual(sink.last("target"), { reachable: true, state: playing, ageMs: 0 });
});

test("a television that reconnects replaces its old stream and keeps its state", (t) => {
  const { hub, television, phone } = setup(t);
  const first = television();
  hub.report(TV, "tv-1", playing);
  const watcher = phone();
  const second = television();
  assert.equal(first.sink.ended, true);
  assert.equal(second.sink.ended, false);
  first.close();
  assert.equal(hub.size().receivers, 1);
  assert.equal(watcher.sink.last("target").state.title, "Night Harbour");
  assert.deepEqual(second.sink.last("watched"), { on: true });
});

test("a session holds four streams and the oldest gives way", (t) => {
  const { phone, hub } = setup(t);
  const streams = Array.from({ length: 5 }, () => phone());
  assert.deepEqual(streams.map(({ sink }) => sink.ended), [true, false, false, false, false]);
  assert.equal(hub.size().streams, 4);
});

test("a reader that stopped reading is cut off instead of filling the memory", (t) => {
  const { hub, television, phone } = setup(t);
  television();
  const { sink } = phone();
  sink.backlog = 65 * 1024;
  hub.report(TV, "tv-1", playing);
  assert.equal(sink.destroyed, true);
  assert.equal(hub.size().streams, 1);
});

test("a heartbeat keeps the stream alive and ends one whose access is gone", (t) => {
  const { television } = setup(t);
  let allowed = true;
  const { sink } = television(TV, () => allowed);
  t.mock.timers.tick(20_000);
  assert.equal(sink.raw.at(-1), ": alive\n\n");
  allowed = false;
  t.mock.timers.tick(20_000);
  assert.equal(sink.ended, true);
});

test("signing out one device closes its stream only, and an account's end closes them all", (t) => {
  const { hub, television, phone } = setup(t);
  const tv = television();
  const watcher = phone();
  hub.dropSession(PHONE.sid);
  assert.equal(watcher.sink.ended, true);
  assert.equal(tv.sink.ended, false);
  hub.dropUser(TV.userId);
  assert.equal(tv.sink.ended, true);
});

test("a command waiting when the television leaves is answered at once", async (t) => {
  const { hub, television } = setup(t);
  const { close } = television();
  const answer = hub.play("usr_1", "tv-1", play, null);
  close();
  assert.equal(await answer, "unreachable");
});

test("a closing server says so, ends every stream and takes no new one", (t) => {
  const { hub, television, phone } = setup(t);
  const { sink } = television();
  hub.close();
  assert.equal(sink.events.at(-1)?.event, "restart");
  assert.equal(sink.ended, true);
  assert.equal(phone().close, undefined);
});

test("an answer nobody waits for any more does not bring back what the television played before", async (t) => {
  const { hub, television } = setup(t);
  television();
  const silent = hub.probe("usr_1", ["tv-1"]);
  t.mock.timers.tick(1_500);
  await silent;
  hub.report(TV, "tv-1", { ...playing, phase: "paused" });
  assert.equal(hub.reply(TV, "tv-1", { id: "gone", result: "here", state: playing }), false);
  const sink = new Sink();
  hub.open({ owner: PHONE, sink, current: () => true, watch: "tv-1" });
  assert.equal(sink.last("target").state.phase, "paused");
});

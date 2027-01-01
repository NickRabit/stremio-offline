import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { LiveTitle } from "./messages.js";
import {
  LOST_DROPPED_MS, LOST_IGNORED_MS, PARTY_CODE_KEPT_MS, PARTY_CODE_MS, PARTY_EMPTY_MS, PARTY_MAX_MEMBERS, partyPosition, PartyRegistry,
  STALL_GRACE_MS, STALL_WAIT_MS, START_LEAD_MS, START_WAIT_MS, type OwnTitle, type PartyDevice, type PartyView,
} from "./party.js";

const FILM: LiveTitle = { kind: "title", type: "series", id: "tt1", season: 1, episode: 1 };
const OWN: OwnTitle = { title: FILM, name: "Long Lane" };
const device = (name: string, over: Partial<PartyDevice> = {}): PartyDevice =>
  ({ key: `key-${name}`, userId: `usr-${name}`, sid: `sid-${name}`, name, child: false, ...over });

const setup = (t: TestContext) => {
  let now = 1_000_000;
  const seen = new Map<string, PartyView>();
  const ended = new Map<string, string>();
  const parties = new PartyRegistry({
    now: () => now,
    tell: (member, event, data) => {
      if (event === "party") seen.set(member, structuredClone(data as PartyView)); else ended.set(member, (data as { reason: string }).reason);
    },
  });
  t.after(() => parties.close());
  const ann = device("Ann", { label: "Ann's laptop" });
  const id = parties.create(ann, FILM, OWN, { position: 100 });
  const enter = (who: PartyDevice, own = OWN) => {
    const { nonce } = parties.preview(who.userId, id);
    const { title } = parties.redeem(who.userId, nonce);
    const member = parties.join(id, who, title, own);
    parties.connected(id, member, who.sid);
    return member;
  };
  const host = parties.member(id, ann)!.id;
  parties.connected(id, host, ann.sid);
  const view = (member = host) => seen.get(member)!;
  const pass = (ms: number) => { for (let left = ms; left > 0; left -= 500) { now += Math.min(500, left); parties.tick(); } };
  const ready = (...people: PartyDevice[]) => {
    for (const who of people) parties.report(id, who, { revision: view().timeline.revision, status: "ready" });
  };
  const position = () => partyPosition(view().timeline, now);
  return { parties, id, ann, host, enter, view, ended, pass, ready, position, now: () => now };
};

test("a party starts paused and everybody starts on the same later instant once all are ready", (t) => {
  const { parties, id, ann, enter, view, ready, pass, position, now } = setup(t);
  assert.deepEqual([view().timeline.state, view().timeline.position], ["paused", 100]);
  const bob = device("Bob");
  enter(bob);
  ready(ann);
  parties.command(id, bob, { action: "resume" });
  assert.deepEqual([view().timeline.state, view().waitingFor, view().last], ["waiting", ["Bob"], { seq: 2, by: "Bob", deed: "resume" }]);
  ready(bob);
  assert.deepEqual(view().timeline, { revision: 1, state: "playing", position: 100, at: now() + START_LEAD_MS });
  pass(START_LEAD_MS + 4_000);
  assert.equal(position(), 104);
});

test("pausing keeps the place and a seek moves everybody", (t) => {
  const { parties, id, ann, enter, view, ready, pass } = setup(t);
  const bob = device("Bob");
  enter(bob);
  ready(ann, bob);
  parties.command(id, ann, { action: "resume" });
  pass(START_LEAD_MS + 10_000);
  parties.command(id, bob, { action: "pause" });
  assert.deepEqual([view().timeline.state, view().timeline.position, view().timeline.revision], ["paused", 110, 1]);
  parties.command(id, ann, { action: "seek", revision: 1, position: 500 });
  assert.deepEqual([view().timeline.state, view().timeline.position, view().timeline.revision], ["paused", 500, 2], "a paused party stays paused");
  ready(ann, bob);
  parties.command(id, ann, { action: "resume" });
  assert.equal(view().timeline.state, "playing");
  parties.command(id, ann, { action: "seek", revision: 2, position: 900 });
  assert.deepEqual([view().timeline.state, view().timeline.position], ["waiting", 900]);
});

test("a command about a place somebody already left is refused", (t) => {
  const { parties, id, ann, enter, view } = setup(t);
  const bob = device("Bob");
  enter(bob);
  parties.command(id, ann, { action: "seek", revision: 1, position: 110 });
  assert.throws(() => parties.command(id, bob, { action: "seek", revision: 1, position: 110 }), { status: 409 });
  assert.throws(() => parties.mayChangeTitle(id, bob, 1, true), { status: 409 });
  assert.equal(view().timeline.position, 110);
});

test("nobody waits longer than fifteen seconds for a slow start", (t) => {
  const { parties, id, ann, enter, view, ready, pass } = setup(t);
  enter(device("Bob"));
  ready(ann);
  parties.command(id, ann, { action: "resume" });
  pass(START_WAIT_MS - 500);
  assert.equal(view().timeline.state, "waiting");
  pass(500);
  assert.equal(view().timeline.state, "playing");
});

test("a stalled device stops the others at their place, at most thirty seconds and at most twice", (t) => {
  const { parties, id, ann, enter, view, ready, pass } = setup(t);
  const bob = device("Bob");
  enter(bob);
  ready(ann, bob);
  parties.command(id, ann, { action: "resume" });
  const stall = () => parties.report(id, bob, { revision: view().timeline.revision, status: "stalled" });
  stall();
  assert.equal(view().timeline.state, "playing", "loading right after joining is not a stall");
  ready(bob);
  pass(STALL_GRACE_MS + START_LEAD_MS);
  stall();
  assert.deepEqual([view().timeline.state, view().timeline.position, view().waitingFor], ["waiting", 110, ["Bob"]]);
  ready(ann);
  assert.equal(view().timeline.state, "waiting");
  ready(bob);
  assert.equal(view().timeline.state, "playing");
  pass(5_000);
  stall();
  ready(ann);
  pass(STALL_WAIT_MS - 500);
  assert.equal(view().timeline.state, "waiting");
  pass(500);
  assert.equal(view().timeline.state, "playing", "it goes on without it");
  ready(bob);
  pass(STALL_GRACE_MS + 1_000);
  stall();
  assert.equal(view().timeline.state, "playing", "a third time in five minutes stops nobody");
});

test("a device that disappeared is not waited for and later leaves", (t) => {
  const { parties, id, ann, enter, view, ready, pass } = setup(t);
  const bob = enter(device("Bob"));
  parties.lost(id, bob);
  pass(LOST_IGNORED_MS);
  ready(ann);
  parties.command(id, ann, { action: "resume" });
  assert.equal(view().timeline.state, "playing");
  assert.equal(view().members[1]!.status, "lost");
  pass(LOST_DROPPED_MS);
  assert.deepEqual(view().members.map((member) => member.name), ["Ann"]);
});

test("a late joiner does not hold the others up", (t) => {
  const { parties, id, ann, enter, view, ready, pass } = setup(t);
  ready(ann);
  parties.command(id, ann, { action: "resume" });
  pass(20_000);
  const bob = device("Bob");
  enter(bob);
  parties.report(id, bob, { revision: 1, status: "loading" });
  assert.equal(view().timeline.state, "playing");
});

test("the longest-present adult takes over from the host and children never lead", (t) => {
  const { parties, id, ann, enter, view, ended } = setup(t);
  const kid = enter(device("Kid", { child: true }));
  const bob = enter(device("Bob"));
  parties.leave(id, ann);
  assert.deepEqual([view(bob).host, view(bob).canControl, view(kid).canControl, view(kid).canInvite], [true, true, false, false]);
  parties.leave(id, device("Bob"));
  assert.equal(ended.get(kid), "ended", "only a child is left");
  assert.equal(parties.size().parties, 0);
});

test("a child cannot start, invite or control, and only the host decides who may", (t) => {
  const { parties, id, ann, enter, view } = setup(t);
  const kid = device("Kid", { child: true });
  const bob = device("Bob");
  enter(kid);
  const member = enter(bob);
  assert.throws(() => parties.create(kid, FILM, OWN, { position: 0 }), { status: 403 });
  assert.throws(() => parties.invite(id, kid), { status: 403 });
  assert.throws(() => parties.command(id, kid, { action: "pause" }), { status: 403 });
  assert.throws(() => parties.setControl(id, bob, "host"), { status: 403 });
  assert.throws(() => parties.mayChangeTitle(id, bob, 1, false), { status: 403 });
  parties.setControl(id, ann, "host");
  assert.equal(view(member).canControl, false);
  assert.throws(() => parties.command(id, bob, { action: "pause" }), { status: 403 });
  parties.command(id, ann, { action: "pause" });
});

test("a code admits for ten minutes, a new one follows only near its end, and a nonce works once for its account", (t) => {
  const { parties, id, ann, pass } = setup(t);
  const first = parties.invite(id, ann).code;
  pass(PARTY_CODE_MS - PARTY_CODE_KEPT_MS);
  assert.deepEqual(parties.invite(id, ann), { code: first, expiresIn: PARTY_CODE_KEPT_MS / 1000 }, "somebody may be typing it");
  pass(1);
  const { code } = parties.invite(id, ann);
  assert.throws(() => parties.find("usr-Bob", { code: first }), { status: 410 });
  assert.equal(parties.find("usr-Bob", { code: `${code.slice(0, 4)}-${code.slice(4).toLowerCase()}` }).id, id);
  assert.throws(() => parties.find("usr-Bob", { id }), { status: 404 }, "an id admits only accounts already inside");
  const { nonce } = parties.preview("usr-Bob", id);
  assert.throws(() => parties.redeem("usr-Eve", nonce), { status: 410 });
  parties.redeem("usr-Bob", nonce);
  assert.throws(() => parties.redeem("usr-Bob", nonce), { status: 410 });
  pass(PARTY_CODE_MS);
  assert.throws(() => parties.find("usr-Bob", { code }), { status: 410 });
});

test("a new title restarts everybody who may open it and drops who may not", (t) => {
  const { parties, id, ann, enter, view, ended } = setup(t);
  const bob = enter(device("Bob"));
  const kid = enter(device("Kid", { child: true }));
  const next: LiveTitle = { ...FILM, episode: 2 };
  const own = { title: next, name: "Second" };
  parties.changeTitle(id, ann, 1, next, new Map<string, OwnTitle>([["usr-Ann", own], ["usr-Bob", { title: { kind: "file", path: "own.mkv" }, name: "Mine" }]]));
  assert.equal(ended.get(kid), "access");
  assert.deepEqual(view(bob).own, { title: { kind: "file", path: "own.mkv" }, name: "Mine" });
  assert.deepEqual([view().timeline.position, view().timeline.revision, view().timeline.state], [0, 2, "waiting"]);
  assert.throws(() => parties.join(id, device("Late"), FILM, OWN), { status: 410 }, "the check was made for the title before");
});

test("rights withdrawn during the party end the membership", async (t) => {
  const { parties, id, enter, view, ended } = setup(t);
  const bob = enter(device("Bob"));
  await parties.recheck(async (userId) => userId === "usr-Bob" ? undefined : { own: OWN, child: false });
  assert.equal(ended.get(bob), "access");
  assert.equal(view().members.length, 1);
  await parties.recheck(async () => ({ own: OWN, child: true }));
  assert.equal(parties.size().parties, 0, "a host that became a child leads nobody");
  assert.equal(parties.member(id, device("Ann")), undefined);
});

test("one device of an account records, and the last one left is the one that finishes", (t) => {
  const { parties, id, ann, enter, view, ready } = setup(t);
  const tv = device("Ann", { key: "key-tv", sid: "sid-tv" });
  enter(tv);
  const bob = device("Bob");
  enter(bob);
  ready(ann, tv, bob);
  assert.deepEqual(parties.recorder(id, ann), { record: true, final: false });
  assert.deepEqual(parties.recorder(id, tv), { record: false, final: false });
  assert.deepEqual(parties.recorder(id, bob), { record: true, final: true });
  parties.report(id, ann, { revision: view().timeline.revision, status: "apart" });
  assert.equal(parties.recorder(id, tv).record, true, "the one in step takes over");
  assert.equal(parties.recorder(id, ann).record, false);
  parties.leave(id, ann);
  assert.deepEqual(parties.recorder(id, tv), { record: true, final: true });
  assert.deepEqual(parties.recorder(id, ann), { record: true, final: true }, "outside the party it is a device like any other");
  assert.deepEqual(parties.recorder("unknown", tv), { record: true, final: true });
});

test("two devices of one account are told apart for that account only", (t) => {
  const { parties, id, enter, view, ready } = setup(t);
  const tv = device("Ann", { key: "key-tv", sid: "sid-tv", label: "Living room" });
  const bob = device("Bob", { label: "Bob's phone" });
  enter(tv);
  const guest = enter(bob);
  assert.deepEqual(view().members.map((member) => [member.name, member.device]), [["Ann", "Ann's laptop"], ["Ann", "Living room"], ["Bob", undefined]]);
  ready(device("Ann"), bob);
  parties.command(id, bob, { action: "resume" });
  assert.deepEqual(view().waitingFor, ["Ann · Living room"]);
  assert.deepEqual(view(guest).members.map((member) => member.device), [undefined, undefined, undefined]);
  assert.deepEqual(view(guest).waitingFor, ["Ann"]);
  parties.leave(id, tv);
  assert.equal(view().members[0]!.device, undefined);
});

test("the film stops at its end instead of running past it", (t) => {
  const { parties, id, ann, view, ready, pass } = setup(t);
  parties.report(id, ann, { revision: 1, status: "ready", duration: 105 });
  parties.command(id, ann, { action: "resume" });
  pass(START_LEAD_MS + 6_000);
  assert.deepEqual([view().timeline.state, view().timeline.position], ["paused", 105]);
  ready(ann);
});

test("the time line follows the picture of somebody who is alone, and nobody's once there are two", (t) => {
  const { parties, id, ann, enter, view, ready, pass, position } = setup(t);
  ready(ann);
  parties.command(id, ann, { action: "resume" });
  const revision = view().timeline.revision;
  parties.report(id, ann, { revision, status: "ready", position: 90 });
  assert.equal(view().timeline.position, 100, "the start is still ahead");
  pass(START_LEAD_MS + 10_000);
  parties.report(id, ann, { revision, status: "ready", duration: 120, position: 107.5 });
  assert.deepEqual([view().timeline.revision, position()], [revision, 107.5]);
  pass(11_000);
  assert.equal(view().timeline.state, "playing", "the film is not stopped before its real end");
  enter(device("Bob"));
  parties.report(id, ann, { revision, status: "ready", position: 50 });
  assert.equal(position(), 118.5);
});

test("the film of somebody alone is not over while the picture stands loading, and its own pause says where it is", (t) => {
  const { parties, id, ann, view, ready, pass } = setup(t);
  ready(ann);
  parties.command(id, ann, { action: "resume" });
  const revision = view().timeline.revision;
  pass(START_LEAD_MS + 1_000);
  parties.report(id, ann, { revision, status: "loading", duration: 120 });
  pass(40_000);
  assert.equal(view().timeline.state, "playing");
  parties.report(id, ann, { revision, status: "ready", position: 101 });
  parties.command(id, ann, { action: "pause" });
  parties.report(id, ann, { revision, status: "ready", position: 100.5 });
  assert.deepEqual([view().timeline.state, view().timeline.position], ["paused", 100.5]);
});

test("a party nobody is connected to ends, and its place is free again", (t) => {
  const { parties, id, host, pass } = setup(t);
  parties.lost(id, host);
  pass(PARTY_EMPTY_MS - 1_000);
  assert.equal(parties.size().parties, 1);
  pass(1_000);
  assert.equal(parties.size().parties, 0);
});

test("a party holds eight devices, and a device is in one party at a time", (t) => {
  const { parties, id, ann, enter } = setup(t);
  for (let at = 1; at < PARTY_MAX_MEMBERS; at += 1) enter(device(`Guest ${at}`));
  assert.throws(() => enter(device("One too many")), { status: 409 });
  const other = parties.create(ann, FILM, OWN, { position: 0 });
  assert.equal(parties.member(id, ann), undefined);
  assert.ok(parties.member(other, ann));
});

test("a report that comes late does not give a new title the length of the last one", (t) => {
  const { parties, id, ann, view, ready, pass } = setup(t);
  parties.report(id, ann, { revision: 1, status: "ready", duration: 1_200 });
  const second: LiveTitle = { ...FILM, episode: 2 };
  parties.changeTitle(id, ann, 1, second, new Map([[ann.userId, { title: second, name: "Long Lane" }]]));
  parties.report(id, ann, { revision: 2, status: "ready", duration: 2_400 });
  parties.report(id, ann, { revision: 1, status: "ready", duration: 1_200 });
  parties.command(id, ann, { action: "resume" });
  ready(ann);
  pass(1_300_000);
  assert.equal(view().timeline.state, "playing");
});

test("whoever presses Next, everybody gets the episode that was offered", (t) => {
  const { parties, id, ann, enter, view } = setup(t);
  const bob = enter(device("Bob"));
  const second: LiveTitle = { ...FILM, episode: 2 };
  parties.setNext(id, FILM, { title: second, names: new Map([[ann.userId, "S1 · E2"]]) });
  assert.equal(view().next, "S1 · E2");
  assert.equal(view(bob).next, undefined, "an account that may not open it does not learn of it");
  assert.deepEqual(parties.nextOf(id), second);
});

test("a new title comes together with its place, also when somebody has to leave for it", (t) => {
  const { parties, id, ann, enter, view, ended } = setup(t);
  const bob = enter(device("Bob"));
  const second: LiveTitle = { ...FILM, episode: 2 };
  const own = new Map([[ann.userId, { title: second, name: "Long Lane" }]]);
  const seen: Array<[number | undefined, number]> = [];
  t.mock.method(parties as unknown as { publish(party: { timeline: { revision: number }; title: LiveTitle }): void }, "publish",
    (party: { timeline: { revision: number }; title: LiveTitle }) => { seen.push([(party.title as { episode?: number }).episode, party.timeline.revision]); });
  parties.changeTitle(id, ann, view().timeline.revision, second, own);
  assert.equal(ended.get(bob), "access");
  assert.deepEqual(seen, [[2, 2]]);
});

test("a device without a player neither takes the last report nor records in place of one that is loading", (t) => {
  const { parties, id, ann, enter, ready } = setup(t);
  const tv = device("tv", { userId: ann.userId });
  enter(tv);
  ready(ann, tv);
  parties.report(id, ann, { revision: 1, status: "apart" });
  assert.deepEqual(parties.recorder(id, tv), { record: true, final: true });
  parties.report(id, tv, { revision: 1, status: "loading" });
  assert.equal(parties.recorder(id, tv).record, true);
  assert.equal(parties.recorder(id, ann).record, false);
  parties.report(id, tv, { revision: 1, status: "apart" });
  assert.equal(parties.recorder(id, tv).record, true, "both stand apart, and the one that reports has the player");
});

test("a device that closed the player leaves the recording to the one that goes on", (t) => {
  const { parties, id, ann, enter, ready } = setup(t);
  const tv = device("tv", { userId: ann.userId });
  enter(tv);
  ready(ann, tv);
  assert.equal(parties.recorder(id, tv).record, false);
  parties.report(id, ann, { revision: 1, status: "apart" });
  assert.equal(parties.recorder(id, tv).record, true);
});

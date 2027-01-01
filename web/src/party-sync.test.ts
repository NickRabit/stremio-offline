import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cases from "./party-drift-cases.json";
import { correctDrift, PartyDriver, partyPosition, sameTitle, ServerClock } from "./party-sync";
import type { PartyTimeline } from "./types";

describe("correctDrift", () => {
  it.each(cases)("$name", ({ name: _name, expect: wanted, ...drift }) => { expect(correctDrift(drift)).toBe(wanted); });
});

describe("ServerClock", () => {
  it("trusts the answer with the shortest round trip", async () => {
    let local = 1_000;
    const trips = [400, 40, 200];
    const clock = new ServerClock(async () => {
      const trip = trips.shift()!;
      local += trip * 0.9;
      const now = local + 7_000;
      local += trip * 0.1;
      return { now };
    }, () => local);
    await clock.measure(3);
    expect(Math.abs(clock.now() - local - 7_000)).toBeLessThanOrEqual(20);
  });

  it("keeps what it knew when nothing answers", async () => {
    const clock = new ServerClock(async () => { throw new Error("away"); }, () => 5);
    clock.assume(105);
    await clock.measure(2);
    expect(clock.now()).toBe(105);
  });
});

it("tells titles apart by what names them", () => {
  const episode = { kind: "title", type: "series", id: "tt1", season: 1, episode: 2 } as const;
  expect(sameTitle(episode, { ...episode })).toBe(true);
  expect(sameTitle(episode, { ...episode, episode: 3 })).toBe(false);
  expect(sameTitle({ kind: "file", path: "a" }, { kind: "file", path: "a" })).toBe(true);
  expect(sameTitle(episode, null)).toBe(false);
});

/** A film that plays on fake time, with a load after each seek. */
class Film {
  at = 0; playing = false; rate = 1; loadMs = 0; loading = 0; opened = true; broken = false; refuse = false; first = false;
  seeks: number[] = []; rates: number[] = []; plays = 0; short = 0; lag = 0;
  pass(ms: number) {
    if (this.loading > 0) { this.loading -= ms; return; }
    if (this.playing && this.lag > 0) { this.lag -= ms; return; }
    if (this.playing) this.at += ms / 1000 * this.rate;
  }
  player = {
    position: () => this.at, busy: () => !this.opened, failed: () => this.broken, ready: () => this.loading <= 0, paused: () => !this.playing, ended: () => false,
    direct: () => true, covers: () => true, mustPlayFirst: () => this.first,
    play: async () => { this.plays += 1; if (this.refuse) throw Object.assign(new Error("no"), { name: "NotAllowedError" }); this.playing = true; },
    pause: () => { this.playing = false; },
    seek: (to: number) => { this.seeks.push(to); this.at = to - this.short; this.loading = this.loadMs; },
    setRate: (rate: number) => { this.rate = rate; this.rates.push(rate); },
  };
}

describe("PartyDriver", () => {
  let film: Film;
  let reports: string[];
  let touch: boolean[];
  let anchors: number[];
  let driver: PartyDriver;
  let line: PartyTimeline;
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
    film = new Film();
    reports = [];
    touch = [];
    anchors = [];
    driver = new PartyDriver({
      player: film.player, now: () => Date.now(),
      report: (status) => { if (reports.at(-1) !== status) reports.push(status); },
      onTouchNeeded: (needed) => { touch.push(needed); }, anchor: (_, position) => { anchors.push(position); },
    });
  });
  afterEach(() => { driver.stop(); vi.useRealTimers(); });
  const go = (over: Partial<PartyTimeline>) => { line = { revision: 1, state: "paused", position: 100, at: Date.now(), ...over }; driver.follow(line); };
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 10) {
      film.pass(10);
      await vi.advanceTimersByTimeAsync(10);
      if (left % 250 === 0) driver.tick();
    }
  };
  const ahead = () => film.at - partyPosition(line, Date.now());

  it("leaves the speed and the place of somebody alone as they are, and corrects once there are two", async () => {
    film.at = 100;
    film.lag = 2_000;
    driver.alone = true;
    go({ state: "playing" });
    await pass(4_500);
    expect(anchors).toEqual([]);
    await pass(1_000);
    expect(anchors).toHaveLength(1);
    expect(Math.abs(anchors[0]! - film.at)).toBeLessThan(0.6);
    await pass(10_000);
    expect([film.rates, film.seeks, film.playing]).toEqual([[], [], true]);
    go({ position: 117 });
    await pass(500);
    expect([film.seeks, film.playing]).toEqual([[], false]);
    go({ state: "playing", position: film.at + 2 });
    await pass(6_000);
    expect([film.rates, film.seeks]).toEqual([[], []]);
    driver.alone = false;
    await pass(500);
    expect(film.rates).toEqual([1.05]);
  });

  it("keeps the time line of somebody alone with a picture that stands, failed or was paused", async () => {
    film.at = 100;
    driver.alone = true;
    go({ state: "playing" });
    await pass(6_000);
    const stood = film.at;
    film.loading = 7_000;
    await pass(6_000);
    expect(anchors).toHaveLength(2);
    expect(reports).not.toContain("stalled");
    film.broken = true;
    film.at = 0;
    await pass(6_000);
    expect(anchors).toHaveLength(3);
    for (const place of [...anchors, driver.ownPlace(line.revision)!]) expect(Math.abs(place - stood)).toBeLessThan(0.3);
    film.broken = false;
    film.at = stood;
    film.loading = 0;
    go({ position: stood + 9 });
    await pass(2_000);
    expect([anchors.at(-1), anchors.length, film.seeks]).toEqual([stood, 4, []]);
  });

  it("goes to the place, says it is ready and starts at the agreed instant", async () => {
    film.loadMs = 600;
    go({ state: "waiting" });
    expect(film.seeks).toEqual([100]);
    expect(reports).toEqual(["loading"]);
    await pass(1_000);
    expect(reports).toEqual(["loading", "ready"]);
    expect(film.playing).toBe(false);
    go({ state: "playing", at: Date.now() + 500 });
    await pass(490);
    expect(film.playing).toBe(false);
    await pass(60);
    expect(film.playing).toBe(true);
    expect(Math.abs(ahead())).toBeLessThan(0.06);
  });

  it("leaves the picture where it is when only somebody else is being waited for", async () => {
    film.at = 100.4;
    go({ state: "waiting" });
    expect(film.seeks).toEqual([]);
    go({ state: "paused" });
    expect(film.seeks).toEqual([100]);
  });

  it("catches a small difference up with speed and then plays at the normal one", async () => {
    film.at = 100;
    go({ state: "playing" });
    await pass(250);
    film.at -= 1;
    await pass(6_000);
    expect(film.rate).toBe(1.05);
    await pass(25_000);
    expect(film.rate).toBe(1);
    expect(Math.abs(ahead())).toBeLessThan(0.12);
    expect(film.seeks).toEqual([]);
  });

  it("seeks when far behind and waits for the others when it lands ahead of them", async () => {
    film.at = 100;
    go({ state: "playing" });
    await pass(6_000);
    film.at -= 8;
    film.loadMs = 100;
    await pass(250);
    expect(film.seeks).toHaveLength(1);
    await pass(1_500);
    expect(film.rate).toBe(1);
    expect(Math.abs(ahead())).toBeLessThan(0.1);
  });

  it("does not go on seeking a stream that lands short every time", async () => {
    film.short = 6;
    film.loadMs = 300;
    go({ state: "playing", position: 400 });
    await pass(20_000);
    expect(film.playing).toBe(true);
    expect(film.seeks.length).toBeLessThanOrEqual(4);
    await pass(60_000);
    expect(film.seeks.length).toBeLessThanOrEqual(7);
  });

  it("joins late: opens ahead of the others and starts when they get there", async () => {
    film.opened = false;
    go({ state: "playing" });
    await pass(1_000);
    expect(reports).toEqual(["loading"]);
    film.at = 103;
    film.opened = true;
    driver.opened();
    await pass(1_500);
    expect(film.playing).toBe(false);
    await pass(750);
    expect(film.playing).toBe(true);
    expect(Math.abs(ahead())).toBeLessThan(0.1);
  });

  it("reports a stall only after a second and a half without data", async () => {
    film.at = 100;
    go({ state: "playing" });
    await pass(1_000);
    film.loading = 1_200;
    await pass(1_500);
    expect(reports).not.toContain("stalled");
    film.loading = 3_000;
    await pass(2_000);
    expect(reports.at(-1)).toBe("stalled");
    await pass(1_500);
    expect(reports.at(-1)).toBe("ready");
  });

  it("does not hold the others up with a source that cannot be played", () => {
    film.opened = false;
    film.broken = true;
    driver.follow({ revision: 1, state: "waiting", position: 100, at: Date.now() });
    expect(reports).toEqual(["apart"]);
    film.broken = false;
    driver.opened();
    driver.tick();
    expect(reports).toEqual(["apart", "loading"]);
  });

  it("asks for a touch when the browser refuses to start, and starts after it", async () => {
    film.at = 100;
    film.refuse = true;
    go({ state: "playing" });
    await pass(500);
    expect(touch).toEqual([true]);
    expect(reports.at(-1)).toBe("loading");
    film.refuse = false;
    driver.touched();
    await pass(500);
    expect(film.playing).toBe(true);
    expect(reports.at(-1)).toBe("ready");
  });

  it("plays Safari once before the start, so that it may start on its own later", async () => {
    film.at = 100;
    film.first = true;
    go({ state: "waiting" });
    await pass(500);
    expect(film.plays).toBe(1);
    expect(film.playing).toBe(false);
    expect(film.at).toBeCloseTo(100, 0);
    expect(reports.at(-1)).toBe("ready");
  });

  it("leaves a viewer who paused alone and brings them back afterwards", async () => {
    film.at = 100;
    go({ state: "playing" });
    await pass(500);
    driver.setApart(true);
    film.playing = false;
    await pass(10_000);
    expect([film.playing, reports.at(-1)]).toEqual([false, "apart"]);
    driver.setApart(false);
    await pass(2_000);
    expect(film.playing).toBe(true);
    expect(Math.abs(ahead())).toBeLessThan(0.1);
  });

  it("seeks the original once more when the first seek took longer than it had allowed for", async () => {
    film.at = 100;
    go({ state: "playing" });
    await pass(6_000);
    driver.setApart(true);
    film.playing = false;
    await pass(5_000);
    film.loadMs = 1_400;
    driver.setApart(false);
    await pass(5_000);
    expect(film.seeks).toHaveLength(2);
    expect(film.playing).toBe(true);
    expect(Math.abs(ahead())).toBeLessThan(0.1);
  });
});

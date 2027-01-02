import type { LiveTitle, PartyStatus, PartyTimeline } from "./types";

/** Where the time line stands at a moment of the server's clock. */
export const partyPosition = (timeline: PartyTimeline, now: number): number =>
  timeline.position + (timeline.state === "playing" ? Math.max(0, now - timeline.at) / 1000 : 0);

export const sameTitle = (a: LiveTitle | null | undefined, b: LiveTitle | null | undefined): boolean => {
  if (!a || !b) return false;
  if (a.kind === "title" && b.kind === "title") return a.type === b.type && a.id === b.id && a.season === b.season && a.episode === b.episode;
  if (a.kind === "file" && b.kind === "file") return a.path === b.path;
  return a.kind === "remote" && b.kind === "remote" && a.libraryId === b.libraryId && a.itemId === b.itemId;
};

export const SETTLE_MS = 5_000;
export const SEEK_AGAIN_MS = 30_000;
const STALLED_MS = 1_500;
/** A paused picture is set exactly; one that only waits for somebody is not moved for a trifle. */
const PLACED_S = { paused: 0.2, waiting: 0.5, playing: 0.5 };
const EARLY_S = 0.04;
const ALIGN_SEEKS = 3;

export interface Drift {
  /** Seconds the picture is ahead of the time line; negative when it is behind. */
  ahead: number;
  /** The original file, where a seek costs nothing. */
  direct: boolean;
  /** Since the last start or seek of this player. */
  sinceMoveMs: number;
  /** Since the last seek made only to correct. */
  sinceSeekMs: number;
  /** The speed it plays at now. */
  rate: number;
}

/** What brings the picture back in step. The television answers the same table of cases. */
export function correctDrift({ ahead, direct, sinceMoveMs, sinceSeekMs, rate }: Drift): number | "seek" {
  if (sinceMoveMs < SETTLE_MS) return 1;
  const off = Math.abs(ahead);
  if (off > (direct ? 3 : 10) && sinceSeekMs >= SEEK_AGAIN_MS) return "seek";
  const wanted = ahead > 0 ? 0.95 : 1.05;
  // Once correcting, it goes on until really in step, or the speed would keep switching.
  return off < (rate === wanted ? 0.1 : 0.3) ? 1 : wanted;
}

/** The server's clock. The answer with the shortest round trip is the most exact one. */
export class ServerClock {
  private offset = 0;
  constructor(private readonly ask: () => Promise<{ now: number }>, private readonly local: () => number = Date.now) {}

  now = (): number => this.local() + this.offset;

  /** A first estimate from a message whose delay is not known. */
  assume(now: number) { this.offset = now - this.local(); }

  async measure(times: number): Promise<void> {
    let best = Infinity;
    for (let at = 0; at < times; at += 1) {
      const asked = this.local();
      const answer = await this.ask().catch(() => null);
      const trip = this.local() - asked;
      if (!answer || trip >= best) continue;
      best = trip;
      this.offset = answer.now + trip / 2 - this.local();
    }
  }
}

/** What the time line needs to know about a player and ask of it. */
export interface PartyPlayer {
  /** Seconds of the film on screen. */
  position(): number;
  /** The stream is being opened, or restarted elsewhere. */
  busy(): boolean;
  /** Nothing plays until the viewer tries again or picks another source. */
  failed(): boolean;
  /** The picture at the position is there to be played. */
  ready(): boolean;
  paused(): boolean;
  ended(): boolean;
  direct(): boolean;
  /** A seek there restarts nothing: the original file, or a part already converted. */
  covers(position: number): boolean;
  play(): Promise<void>;
  pause(): void;
  seek(position: number): void;
  setRate(rate: number): void;
  /** Safari starts a player on its own later only when it has played once after a touch. */
  mustPlayFirst(): boolean;
}

interface DriverDeps {
  player: PartyPlayer;
  now(): number;
  report(status: PartyStatus): void;
  /** Tells the server where the picture of somebody watching alone really is. */
  anchor?(status: PartyStatus, position: number): void;
  /** The browser wants a touch before it plays. */
  onTouchNeeded(needed: boolean): void;
}

/** Keeps one player on the party's time line. It is given the time line and `tick` four times a
 *  second, and decides nothing for the others. */
export class PartyDriver {
  /** Nobody else is there to be in step with, so neither the speed nor the place is corrected. */
  alone = false;
  private anchoredAt = -Infinity;
  /** The move after which the picture has played alone, and where it was last seen. Its own pause leaves it there. */
  private own?: { revision: number; place?: number };
  private timeline?: PartyTimeline;
  private apart = false;
  private touch = false;
  private played = false;
  private starting = false;
  /** Just opened or moved: a picture that came too early waits for the others instead of slowing down. */
  private aligning = true;
  /** Seeks made while aligning. A quick one is worth repeating once its delay is known. */
  private attempts = 0;
  private rate = 1;
  private placedFor = "";
  private movedAt = -Infinity;
  private soughtAt = -Infinity;
  private starvedSince?: number;
  /** How far ahead a seek of a playing film has to aim, learned from the last one. */
  private lead = 0.5;
  private seekingSince?: number;
  private startTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: DriverDeps) {}

  follow(timeline: PartyTimeline) {
    this.timeline = timeline;
    clearTimeout(this.startTimer);
    this.startTimer = undefined;
    this.tick();
  }

  /** On its own the player does what its viewer says; coming back it returns to the time line. */
  setApart(apart: boolean) {
    if (this.apart === apart) return;
    this.apart = apart;
    this.setRate(1);
    if (apart) this.deps.report("apart");
    else { this.placedFor = ""; this.tick(); }
  }

  isApart() { return this.apart; }

  /** A new stream: whatever was known about the last one is not true of this one. */
  opened() {
    this.played = false;
    this.placedFor = "";
    this.starvedSince = undefined;
    this.seekingSince = undefined;
    this.rate = 1;
    this.aligning = true;
    this.attempts = 0;
    this.movedAt = this.deps.now();
  }

  /** The viewer touched the screen; only now may the player start. */
  touched() {
    this.setTouch(false);
    this.start();
  }

  stop() {
    clearTimeout(this.startTimer);
    this.setRate(1);
    this.setTouch(false);
    this.timeline = undefined;
  }

  tick() {
    const { player } = this.deps;
    const timeline = this.timeline;
    if (!timeline) return;
    if (this.apart) { this.report("apart"); return; }
    const now = this.deps.now();
    if (player.ended() && partyPosition(timeline, now) > player.position() - 2) { this.report("ready"); return; }
    // The others would wait in vain at every start and seek.
    if (player.failed()) { this.starvedSince = undefined; this.report("apart"); this.keep("apart", timeline, now); return; }
    if (player.busy()) { this.starvedSince = undefined; this.report("loading"); this.keep("loading", timeline, now); return; }
    if (this.seekingSince !== undefined && player.ready()) {
      this.lead = Math.min(8, Math.max(0.2, (now - this.seekingSince) / 1000));
      this.seekingSince = undefined;
      this.movedAt = now;
    }
    if (timeline.state !== "playing" || now < timeline.at) { this.hold(timeline, now); return; }
    this.run(timeline, now);
  }

  private hold(timeline: PartyTimeline, now: number) {
    const { player } = this.deps;
    this.starvedSince = undefined;
    this.attempts = 0;
    this.setRate(1);
    if (player.mustPlayFirst() && !this.played) {
      if (player.paused()) { this.start(); this.report("loading"); return; }
      if (!player.ready()) { this.report("loading"); return; }
      this.played = true;
    }
    if (!player.paused()) player.pause();
    const place = `${timeline.revision} ${timeline.position}`;
    const stays = this.alone && this.own?.revision === timeline.revision;
    if (stays && timeline.state === "paused" && player.ready() && Math.abs(player.position() - timeline.position) > PLACED_S.paused && this.placedFor !== place) {
      this.placedFor = place;
      this.deps.anchor?.("ready", player.position());
    }
    if (!stays && Math.abs(player.position() - timeline.position) > PLACED_S[timeline.state] && this.placedFor !== place) {
      this.placedFor = place;
      player.seek(timeline.position);
      this.report("loading");
      return;
    }
    this.report(player.ready() && !this.touch ? "ready" : "loading");
    if (timeline.state === "playing" && this.startTimer === undefined) {
      this.startTimer = setTimeout(() => { this.startTimer = undefined; this.tick(); }, Math.max(0, timeline.at - now));
    }
  }

  private run(timeline: PartyTimeline, now: number) {
    const { player } = this.deps;
    const ahead = player.position() - partyPosition(timeline, now);
    if (this.alone) { this.runAlone(timeline, now); return; }
    if (!player.ready()) {
      this.starvedSince ??= now;
      // Safari loads nothing before it is asked to play.
      if (player.paused() && player.mustPlayFirst()) this.start();
      if (this.seekingSince !== undefined || !this.played) this.report("loading");
      else if (now - this.starvedSince >= STALLED_MS) this.report("stalled");
      return;
    }
    this.starvedSince = undefined;
    if (player.paused()) {
      if (ahead > EARLY_S && ahead < 60) {
        this.startTimer ??= setTimeout(() => { this.startTimer = undefined; this.tick(); }, ahead * 1000);
        this.report("ready");
        return;
      }
      const quick = this.attempts < 2 && player.covers(partyPosition(timeline, now) + this.lead);
      // A stream that never lands close enough plays from where it is, and the correction below takes over.
      if (this.attempts < ALIGN_SEEKS && (ahead < (quick ? -0.4 : -1) || ahead >= 60)) { this.seekAhead(timeline, now); return; }
      this.start();
      this.report(this.touch ? "loading" : "ready");
      return;
    }
    this.report("ready");
    if (this.aligning && ahead > 0.15 && ahead < 60) { this.setRate(1); player.pause(); return; }
    this.aligning = false;
    if (Math.abs(ahead) < 1) this.attempts = 0;
    const answer = correctDrift({
      ahead, direct: player.direct(), sinceMoveMs: now - this.movedAt, sinceSeekMs: now - this.soughtAt, rate: this.rate,
    });
    if (answer !== "seek") { this.setRate(answer); return; }
    this.soughtAt = now;
    this.setRate(1);
    this.seekAhead(timeline, now);
  }

  /** Where the picture of somebody alone was left, for a stream that has to be opened again. */
  ownPlace(revision: number): number | undefined {
    return this.alone && this.own?.revision === revision ? this.own.place : undefined;
  }

  private runAlone(timeline: PartyTimeline, now: number) {
    const { player } = this.deps;
    this.setRate(1);
    this.starvedSince = undefined;
    this.aligning = false;
    this.attempts = 0;
    if (player.paused()) this.start();
    if (this.own?.revision !== timeline.revision) this.own = { revision: timeline.revision };
    if (player.ready()) this.own.place = player.position();
    const status = player.ready() && !this.touch ? "ready" : "loading";
    this.report(status);
    if (!player.paused()) this.keep(status, timeline, now);
  }

  /** The time line of somebody alone stays with the picture, also while that stands. */
  private keep(status: PartyStatus, timeline: PartyTimeline, now: number) {
    const place = this.ownPlace(timeline.revision);
    if (place === undefined || timeline.state !== "playing" || Math.abs(place - partyPosition(timeline, now)) <= 0.3) return;
    // The same rest after a start as the correction takes.
    if (now - this.movedAt < SETTLE_MS || now - this.anchoredAt < SETTLE_MS) return;
    this.anchoredAt = now;
    this.deps.anchor?.(status, place);
  }

  private seekAhead(timeline: PartyTimeline, now: number) {
    this.seekingSince = now;
    this.movedAt = now;
    this.aligning = true;
    this.attempts += 1;
    this.report("loading");
    this.deps.player.seek(partyPosition(timeline, now) + this.lead);
  }

  private start() {
    if (this.starting || this.touch) return;
    this.starting = true;
    this.movedAt = this.deps.now();
    void this.deps.player.play().then(
      () => { this.starting = false; this.setTouch(false); if (this.timeline?.state === "playing") this.played = true; },
      (error: unknown) => { this.starting = false; if ((error as Error | undefined)?.name === "NotAllowedError") this.setTouch(true); },
    );
  }

  private setRate(rate: number) {
    if (this.rate === rate) return;
    this.rate = rate;
    this.deps.player.setRate(rate);
  }

  private setTouch(needed: boolean) {
    if (this.touch === needed) return;
    this.touch = needed;
    this.deps.onTouchNeeded(needed);
  }

  private report(status: PartyStatus) { this.deps.report(status); }
}

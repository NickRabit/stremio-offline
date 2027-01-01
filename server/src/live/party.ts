import { randomBytes, randomInt } from "node:crypto";
import { AppError } from "../errors.js";
import { normalizePairingCode, PAIRING_ALPHABET } from "../pairing.js";
import type { LiveTitle } from "./messages.js";

export const PARTY_CODE_MS = 10 * 60_000;
export const PARTY_CODE_KEPT_MS = 2 * 60_000;
export const PARTY_NONCE_MS = 5 * 60_000;
export const PARTY_MAX_MEMBERS = 8;
export const PARTY_MAX = 16;
export const PARTY_LIFE_MS = 12 * 60 * 60_000;
export const PARTY_EMPTY_MS = 5 * 60_000;
export const START_WAIT_MS = 15_000;
export const STALL_WAIT_MS = 30_000;
export const LOST_IGNORED_MS = 15_000;
export const LOST_DROPPED_MS = 2 * 60_000;
export const STALL_GRACE_MS = 10_000;
export const STALL_WINDOW_MS = 5 * 60_000;
export const STALLS_ALLOWED = 2;
/** Everybody starts on the same instant, so the message has to arrive before it. */
export const START_LEAD_MS = 500;
const MAX_NONCES = 256;
const TICK_MS = 500;

export interface PartyTimeline {
  /** Names one place in one title. A change of either makes a new one; pause and resume do not. */
  revision: number;
  state: "waiting" | "playing" | "paused";
  position: number;
  /** Server time at which `position` holds. In the future for a start everybody is waiting for. */
  at: number;
}

/** A title the way one account may open it, with the words that account may see. */
export interface OwnTitle {
  title: LiveTitle;
  name: string;
  episode?: string;
  poster?: string;
}

export interface PartyDevice { key: string; userId: string; sid: string; name: string; child: boolean; label?: string }

/** One for everybody, as accounts may see different lists of episodes. `names` has only the accounts
 *  that may open it. */
export interface PartyNext { title: LiveTitle; names: ReadonlyMap<string, string> }

export const MEMBER_STATUSES = ["loading", "ready", "stalled", "apart"] as const;
export type MemberStatus = (typeof MEMBER_STATUSES)[number];
/** `position` is where the picture of somebody watching alone really is. */
export interface MemberReport { revision: number; status: MemberStatus; duration?: number; position?: number }

export type PartyCommand =
  | { action: "pause" | "resume" }
  | { action: "seek"; revision: number; position: number };
export type PartyDeed = PartyCommand["action"] | "title" | "joined" | "left" | "refused" | "host" | "control";
export type PartyEnd = "ended" | "access" | "left";

interface Member extends PartyDevice {
  id: string;
  joinedAt: number;
  order: number;
  own: OwnTitle;
  status: MemberStatus;
  /** The revision the status speaks of. */
  revision: number;
  connected: boolean;
  lostAt: number;
  graceUntil: number;
  stalls: number[];
  /** Comes back to the time line by itself; the others do not wait for it. */
  alone: boolean;
  duration?: number;
}

interface Party {
  id: string;
  title: LiveTitle;
  source?: string;
  hostId: string;
  control: "all" | "host";
  timeline: PartyTimeline;
  waitUntil: number;
  waitFor?: string;
  members: Map<string, Member>;
  createdAt: number;
  emptySince?: number;
  code?: { value: string; until: number };
  last?: { seq: number; by: string; deed: PartyDeed };
  next?: PartyNext;
}

export interface PartyView {
  id: string;
  you: string;
  host: boolean;
  canControl: boolean;
  canInvite: boolean;
  control: "all" | "host";
  own: OwnTitle;
  source?: string;
  next?: string;
  timeline: PartyTimeline;
  /** How long the host's version is, to tell a different cut. */
  duration?: number;
  waitingFor: string[];
  /** `device` is told only to its own account, when that one is here on more than one. */
  members: Array<{ id: string; name: string; device?: string; you: boolean; host: boolean; child: boolean; status: MemberStatus | "lost" }>;
  last?: { seq: number; by: string; deed: PartyDeed };
  now: number;
}

export interface PartyRuntime {
  now?: () => number;
  /** Tells one member what the party looks like for it. */
  tell(memberId: string, event: "party" | "party-end", data: unknown): void;
  /** Ends the member's stream after its last message. */
  release?(memberId: string): void;
}

const gone = () => new AppError("This party has ended.", "err.partyGone", 404);
const invalidCode = () => new AppError("This code is not valid any more. Ask for a new one.", "err.partyCode", 410);
const full = () => new AppError("No more devices fit in this party.", "err.partyFull", 409);
/** Two people pressing Next at once would otherwise skip two episodes. */
const moved = () => new AppError("Somebody else was faster.", "err.partyMoved", 409);
const denied = () => new AppError("This account may not do that.", "err.notAllowed", 403);
const id = (bytes = 12) => randomBytes(bytes).toString("base64url");

/** Where everybody should be at `now`. */
export const partyPosition = (line: PartyTimeline, now: number): number =>
  line.state === "playing" ? line.position + Math.max(0, now - line.at) / 1000 : line.position;

/** People watching one title in step. The server keeps the time line and every device follows it, so
 *  no device follows another. In memory only: a restart ends the parties and the players play on. */
export class PartyRegistry {
  private readonly parties = new Map<string, Party>();
  private readonly nonces = new Map<string, { userId: string; partyId: string; until: number }>();
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private order = 0;

  constructor(private readonly runtime: PartyRuntime) {
    this.now = runtime.now ?? Date.now;
  }

  create(device: PartyDevice, title: LiveTitle, own: OwnTitle, input: { position: number; source?: string }): string {
    if (device.child) throw denied();
    this.leaveAll(device);
    if (this.parties.size >= PARTY_MAX) throw new AppError("Too many parties are running.", "err.partyBusy", 503);
    const now = this.now();
    const party: Party = {
      id: id(), title, hostId: "", control: "all",
      timeline: { revision: 1, state: "paused", position: input.position, at: now },
      waitUntil: 0, members: new Map(), createdAt: now,
      ...(input.source ? { source: input.source } : {}),
    };
    this.parties.set(party.id, party);
    const host = this.admit(party, device, own);
    party.hostId = host.id;
    this.timer ??= setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
    return party.id;
  }

  /** The device's membership in this party, or nothing. */
  member(partyId: string, device: Pick<PartyDevice, "key" | "userId">): { id: string; child: boolean } | undefined {
    const party = this.parties.get(partyId);
    return party && this.of(party, device);
  }

  /** The parties the account already takes part in; joining them needs no code. */
  ofAccount(userId: string, key: string): Array<{ id: string; own: OwnTitle; here: boolean; members: string[] }> {
    return [...this.parties.values()].flatMap((party) => {
      const members = [...party.members.values()];
      const mine = members.find((member) => member.userId === userId);
      return mine ? [{
        id: party.id, own: mine.own, here: members.some((member) => member.userId === userId && member.key === key),
        members: members.map((member) => member.name),
      }] : [];
    });
  }

  invite(partyId: string, device: PartyDevice): { code: string; expiresIn: number } {
    const party = this.need(partyId);
    const member = this.of(party, device);
    if (!member) throw gone();
    if (member.child) throw denied();
    // Another member asking must not cancel the invitation somebody has just sent.
    const left = (party.code?.until ?? 0) - this.now();
    if (party.code && left >= PARTY_CODE_KEPT_MS) return { code: party.code.value, expiresIn: Math.floor(left / 1000) };
    let code: string;
    do code = Array.from({ length: 8 }, () => PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)]).join("");
    while ([...this.parties.values()].some((other) => other.code?.value === code));
    party.code = { value: code, until: this.now() + PARTY_CODE_MS };
    return { code, expiresIn: Math.floor(PARTY_CODE_MS / 1000) };
  }

  /** What a code or an id leads to. The caller checks the title before it says anything about it. */
  find(userId: string, by: { code?: unknown; id?: unknown }): { id: string; title: LiveTitle } {
    const now = this.now();
    if (typeof by.id === "string") {
      const party = this.need(by.id);
      if (![...party.members.values()].some((member) => member.userId === userId)) throw gone();
      return { id: party.id, title: party.title };
    }
    const code = normalizePairingCode(by.code);
    const party = code && [...this.parties.values()].find((entry) => entry.code?.value === code && entry.code.until > now);
    if (!party) throw invalidCode();
    return { id: party.id, title: party.title };
  }

  preview(userId: string, partyId: string): {
    nonce: string; host: string; members: string[]; position: number; state: PartyTimeline["state"];
  } {
    const party = this.need(partyId);
    const now = this.now();
    for (const [key, entry] of this.nonces) if (entry.until <= now) this.nonces.delete(key);
    if (this.nonces.size >= MAX_NONCES) this.nonces.delete(this.nonces.keys().next().value!);
    const nonce = id(32);
    this.nonces.set(nonce, { userId, partyId, until: now + PARTY_NONCE_MS });
    return {
      nonce, host: party.members.get(party.hostId)?.name ?? "",
      members: [...party.members.values()].map((member) => member.name),
      position: partyPosition(party.timeline, now), state: party.timeline.state,
    };
  }

  /** The party a nonce admits its account to. It works once, whatever comes of it. */
  redeem(userId: string, nonce: unknown): { id: string; title: LiveTitle } {
    const entry = typeof nonce === "string" ? this.nonces.get(nonce) : undefined;
    if (!entry || entry.userId !== userId) throw invalidCode();
    this.nonces.delete(nonce as string);
    if (entry.until <= this.now()) throw invalidCode();
    const party = this.need(entry.partyId);
    return { id: party.id, title: party.title };
  }

  /** `title` is the one the access check was made for; another one meanwhile needs a new check. */
  join(partyId: string, device: PartyDevice, title: LiveTitle, own: OwnTitle): string {
    const party = this.need(partyId);
    if (party.title !== title) throw invalidCode();
    const before = this.of(party, device);
    if (!before && party.members.size >= PARTY_MAX_MEMBERS) throw full();
    this.leaveAll(device, party.id);
    if (before) {
      Object.assign(before, { sid: device.sid, child: device.child, own, status: "loading", revision: 0, alone: party.timeline.state === "playing" });
      this.publish(party);
      return before.id;
    }
    const member = this.admit(party, device, own);
    this.note(party, member.name, "joined");
    this.publish(party);
    return member.id;
  }

  connected(partyId: string, memberId: string, sid: string): boolean {
    const party = this.parties.get(partyId);
    const member = party?.members.get(memberId);
    if (!party || !member) return false;
    member.sid = sid;
    member.connected = true;
    delete party.emptySince;
    this.publish(party);
    return true;
  }

  lost(partyId: string, memberId: string): void {
    const party = this.parties.get(partyId);
    const member = party?.members.get(memberId);
    if (!party || !member?.connected) return;
    member.connected = false;
    member.lostAt = this.now();
    this.publish(party);
  }

  command(partyId: string, device: PartyDevice, command: PartyCommand): PartyTimeline {
    const { party, member } = this.controller(partyId, device);
    const now = this.now();
    const line = party.timeline;
    if (command.action === "seek") {
      if (command.revision !== line.revision) throw moved();
      this.move(party, command.position);
    } else if (command.action === "resume") {
      if (line.state === "paused") this.go(party, START_WAIT_MS);
    } else if (line.state !== "paused") {
      party.timeline = { ...line, state: "paused", position: partyPosition(line, now), at: now };
      delete party.waitFor;
    }
    this.note(party, member.name, command.action);
    this.publish(party);
    return party.timeline;
  }

  /** Whether the member may put another title on, asked before the title is checked for everybody. */
  mayChangeTitle(partyId: string, device: PartyDevice, revision: number, next: boolean): LiveTitle {
    const { party, member } = this.controller(partyId, device);
    if (!next && member.id !== party.hostId) throw denied();
    if (revision !== party.timeline.revision) throw moved();
    return party.title;
  }

  /** `own` says how each account opens the new title; one that is missing may not and leaves. */
  changeTitle(partyId: string, device: PartyDevice, revision: number, title: LiveTitle, own: ReadonlyMap<string, OwnTitle>, input: { position?: number; source?: string } = {}): PartyTimeline {
    const { party, member } = this.controller(partyId, device);
    if (revision !== party.timeline.revision) throw moved();
    party.title = title;
    delete party.next;
    if (input.source) party.source = input.source; else delete party.source;
    const refused: Member[] = [];
    for (const entry of party.members.values()) {
      delete entry.duration;
      const theirs = own.get(entry.userId);
      if (theirs) entry.own = theirs; else refused.push(entry);
    }
    // Nobody is told before the new place stands: the new title at the old one would be opened there.
    for (const entry of refused) this.remove(party, entry, "access", true);
    if (!this.parties.has(party.id)) throw gone();
    this.move(party, input.position ?? 0, true);
    this.note(party, member.name, "title");
    this.publish(party);
    return party.timeline;
  }

  nextOf(partyId: string): LiveTitle | undefined {
    return this.need(partyId).next?.title;
  }

  /** The accounts taking part. */
  people(partyId: string): string[] {
    return [...new Set([...this.need(partyId).members.values()].map((entry) => entry.userId))];
  }

  /** What plays now, with the title that follows once it is known. */
  playing(partyId: string): { title: LiveTitle; next?: LiveTitle } {
    const { title, next } = this.need(partyId);
    return { title, ...(next ? { next: next.title } : {}) };
  }

  ids(): string[] {
    return [...this.parties.keys()];
  }

  setNext(partyId: string, title: LiveTitle, next: PartyNext | undefined): void {
    const party = this.parties.get(partyId);
    if (party?.title !== title) return;
    const said = (entry: PartyNext | undefined) => entry && JSON.stringify([entry.title, [...entry.names].sort()]);
    if (said(party.next) === said(next)) return;
    if (next) party.next = next; else delete party.next;
    this.publish(party);
  }

  setControl(partyId: string, device: PartyDevice, control: "all" | "host"): void {
    const { party, member } = this.controller(partyId, device);
    if (member.id !== party.hostId) throw denied();
    if (party.control === control) return;
    party.control = control;
    this.note(party, member.name, "control");
    this.publish(party);
  }

  report(partyId: string, device: PartyDevice, report: MemberReport): PartyTimeline {
    const party = this.need(partyId);
    const member = this.of(party, device);
    if (!member) throw gone();
    const now = this.now();
    // A report about a place everybody has left says nothing about the one they are at.
    if (report.revision !== party.timeline.revision) return party.timeline;
    if (report.duration) member.duration = report.duration;
    const before = member.status;
    member.status = report.status;
    member.revision = report.revision;
    if (report.status === "ready") {
      if (member.alone) member.graceUntil = now + STALL_GRACE_MS;
      member.alone = false;
    } else if (before === "apart") member.alone = true;
    if (report.status === "stalled" && before !== "stalled") this.stall(party, member, now);
    // With nobody to be in step with, the time line follows the picture and not the other way round.
    const line = party.timeline;
    if (report.position !== undefined && this.isAlone(party, member) && line.state !== "waiting" && now >= line.at) party.timeline = { ...line, position: report.position, at: now };
    this.settle(party);
    this.publish(party);
    return party.timeline;
  }

  leave(partyId: string, device: Pick<PartyDevice, "key" | "userId">): void {
    const party = this.parties.get(partyId);
    const member = party && this.of(party, device);
    if (!party || !member) return;
    this.remove(party, member, "left");
  }

  dropSession(sid: string): void {
    this.dropWhere((member) => member.sid === sid);
  }

  dropUser(userId: string): void {
    this.dropWhere((member) => member.userId === userId);
  }

  /** Asks again who may still open what is playing; called when rights or content changed. */
  async recheck(own: (userId: string, title: LiveTitle) => Promise<{ own: OwnTitle; child: boolean } | undefined>): Promise<void> {
    await Promise.all([...this.parties.values()].map(async (party) => {
      const { title } = party;
      for (const userId of new Set([...party.members.values()].map((member) => member.userId))) {
        const theirs = await own(userId, title).catch(() => undefined);
        if (party.title !== title || !this.parties.has(party.id)) return;
        for (const member of [...party.members.values()]) {
          if (member.userId !== userId) continue;
          if (!theirs) this.remove(party, member, "access");
          else {
            member.own = theirs.own;
            member.child = theirs.child;
            if (member.child && member.id === party.hostId) this.handOver(party);
          }
        }
      }
      if (this.parties.has(party.id)) this.publish(party);
    }));
  }

  /** One device per account writes the progress. `record` is false for the others, and `final` is
   *  false for a recorder whose account goes on watching on another device. */
  recorder(partyId: unknown, device: Pick<PartyDevice, "key" | "userId">): { record: boolean; final: boolean } {
    const party = typeof partyId === "string" ? this.parties.get(partyId) : undefined;
    const member = party && this.of(party, device);
    if (!party || !member) return { record: true, final: true };
    const own = [...party.members.values()].filter((entry) => entry.userId === member.userId && entry.connected).sort((a, b) => a.order - b.order);
    // One that is apart may have no player at all, so it neither records for the others nor ends for them.
    const chosen = own.find((entry) => entry.status === "ready" && !entry.alone) ?? own.find((entry) => entry.status !== "apart") ?? member;
    return { record: chosen.id === member.id, final: own.every((entry) => entry.id === member.id || entry.status === "apart") };
  }

  size(): { parties: number; members: number } {
    return { parties: this.parties.size, members: [...this.parties.values()].reduce((sum, party) => sum + party.members.size, 0) };
  }

  close(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.parties.clear();
    this.nonces.clear();
  }

  tick(): void {
    const now = this.now();
    for (const party of [...this.parties.values()]) {
      if (now - party.createdAt > PARTY_LIFE_MS) { this.end(party); continue; }
      const members = [...party.members.values()];
      if (members.every((member) => !member.connected)) {
        party.emptySince ??= Math.max(...members.map((member) => member.lostAt));
        if (now - party.emptySince >= PARTY_EMPTY_MS) this.end(party);
        continue;
      }
      for (const member of members) {
        if (!member.connected && now - member.lostAt >= LOST_DROPPED_MS) this.remove(party, member, "left");
      }
      if (!this.parties.has(party.id)) continue;
      const line = party.timeline;
      const duration = party.members.get(party.hostId)?.duration;
      // The line runs on while the picture of somebody alone stands loading; the film is not over by that.
      const stands = members.some((member) => member.connected && member.status !== "ready" && this.isAlone(party, member));
      if (line.state === "playing" && duration && partyPosition(line, now) >= duration && !stands) {
        party.timeline = { ...line, state: "paused", position: duration, at: now };
        this.publish(party);
      } else if (line.state === "waiting" && this.settle(party)) this.publish(party);
    }
    if (!this.parties.size) this.close();
  }

  /** Somebody who only lost the connection is nobody to be in step with. */
  private isAlone(party: Party, member: Member): boolean {
    return [...party.members.values()].every((entry) => entry === member || !entry.connected);
  }

  private need(partyId: string): Party {
    const party = this.parties.get(partyId);
    if (!party) throw gone();
    return party;
  }

  private of(party: Party, device: Pick<PartyDevice, "key" | "userId">): Member | undefined {
    return [...party.members.values()].find((member) => member.key === device.key && member.userId === device.userId);
  }

  private controller(partyId: string, device: PartyDevice): { party: Party; member: Member } {
    const party = this.need(partyId);
    const member = this.of(party, device);
    if (!member) throw gone();
    if (!this.controls(party, member)) throw denied();
    return { party, member };
  }

  private controls(party: Party, member: Member): boolean {
    return !member.child && (party.control === "all" || member.id === party.hostId);
  }

  private admit(party: Party, device: PartyDevice, own: OwnTitle): Member {
    const now = this.now();
    const member: Member = {
      ...device, id: id(), joinedAt: now, order: this.order++, own, status: "loading", revision: 0,
      connected: false, lostAt: now, graceUntil: now + STALL_GRACE_MS, stalls: [],
      alone: party.timeline.state === "playing",
    };
    party.members.set(member.id, member);
    return member;
  }

  private move(party: Party, position: number, play = party.timeline.state !== "paused"): void {
    const now = this.now();
    party.timeline = { revision: party.timeline.revision + 1, state: "paused", position, at: now };
    for (const member of party.members.values()) {
      member.graceUntil = now + STALL_GRACE_MS;
      member.alone = false;
      if (member.status !== "apart") member.status = "loading";
    }
    if (play) this.go(party, START_WAIT_MS);
  }

  /** Plays when everybody is there, and waits for those who are not. */
  private go(party: Party, limitMs: number): void {
    const now = this.now();
    party.timeline = { ...party.timeline, state: "waiting", at: now };
    party.waitUntil = now + limitMs;
    delete party.waitFor;
    this.settle(party);
  }

  /** Whether a wait ended just now. */
  private settle(party: Party): boolean {
    if (party.timeline.state !== "waiting") return false;
    const now = this.now();
    const missing = this.missing(party);
    if (missing.length && now < party.waitUntil) return false;
    for (const member of missing) member.alone = true;
    delete party.waitFor;
    party.timeline = { ...party.timeline, state: "playing", at: now + START_LEAD_MS };
    return true;
  }

  private missing(party: Party): Member[] {
    const now = this.now();
    return [...party.members.values()].filter((member) => !member.alone && member.status !== "apart"
      && (member.connected || now - member.lostAt < LOST_IGNORED_MS)
      && !(member.status === "ready" && member.revision === party.timeline.revision));
  }

  private stall(party: Party, member: Member, now: number): void {
    if (party.timeline.state !== "playing" || member.alone || now < member.graceUntil) return;
    member.stalls = member.stalls.filter((at) => now - at < STALL_WINDOW_MS);
    if (member.stalls.length >= STALLS_ALLOWED) { member.alone = true; return; }
    member.stalls.push(now);
    party.timeline = {
      revision: party.timeline.revision + 1, state: "waiting", position: partyPosition(party.timeline, now), at: now,
    };
    party.waitUntil = now + STALL_WAIT_MS;
    party.waitFor = member.id;
  }

  private remove(party: Party, member: Member, reason: PartyEnd, quiet = false): void {
    if (!party.members.delete(member.id)) return;
    this.runtime.tell(member.id, "party-end", { reason });
    this.runtime.release?.(member.id);
    if (!party.members.size) { this.end(party); return; }
    this.note(party, member.name, reason === "access" ? "refused" : "left");
    if (member.id === party.hostId) this.handOver(party);
    if (quiet || !this.parties.has(party.id)) return;
    this.settle(party);
    this.publish(party);
  }

  private handOver(party: Party): void {
    const next = [...party.members.values()].filter((member) => !member.child)
      .sort((a, b) => Number(b.connected) - Number(a.connected) || a.order - b.order)[0];
    if (!next) { this.end(party); return; }
    party.hostId = next.id;
    this.note(party, next.name, "host");
  }

  private end(party: Party): void {
    if (!this.parties.delete(party.id)) return;
    for (const member of party.members.values()) {
      this.runtime.tell(member.id, "party-end", { reason: "ended" });
      this.runtime.release?.(member.id);
    }
    party.members.clear();
  }

  private leaveAll(device: PartyDevice, except?: string): void {
    for (const party of [...this.parties.values()]) {
      const member = party.id !== except && this.of(party, device);
      if (member) this.remove(party, member, "left");
    }
  }

  private dropWhere(match: (member: Member) => boolean): void {
    for (const party of [...this.parties.values()]) {
      for (const member of [...party.members.values()]) if (match(member)) this.remove(party, member, "access");
    }
  }

  private note(party: Party, by: string, deed: PartyDeed): void {
    party.last = { seq: (party.last?.seq ?? 0) + 1, by, deed };
  }

  private publish(party: Party): void {
    for (const member of party.members.values()) {
      if (member.connected) this.runtime.tell(member.id, "party", this.view(party, member));
    }
  }

  private view(party: Party, viewer: Member): PartyView {
    const members = [...party.members.values()];
    const line = party.timeline;
    const missing = line.state === "waiting" ? this.missing(party) : [];
    // After a stall everybody reports in again; only the one who stalled is worth naming.
    const stalled = missing.filter((member) => member.id === party.waitFor);
    const waiting = stalled.length ? stalled : missing;
    const duration = party.members.get(party.hostId)?.duration;
    const next = party.next?.names.get(viewer.userId);
    const device = (member: Member) => member.userId === viewer.userId && members.some((other) => other !== member && other.userId === member.userId) ? member.label : undefined;
    return {
      id: party.id, you: viewer.id, host: viewer.id === party.hostId, canControl: this.controls(party, viewer),
      canInvite: !viewer.child, control: party.control, own: viewer.own,
      ...(party.source ? { source: party.source } : {}),
      ...(next ? { next } : {}),
      timeline: line,
      ...(duration ? { duration } : {}),
      waitingFor: waiting.map((member) => [member.name, device(member)].filter(Boolean).join(" · ")),
      members: members.map((member) => ({
        id: member.id, name: member.name, ...(device(member) ? { device: device(member) } : {}), you: member.id === viewer.id, host: member.id === party.hostId, child: member.child,
        status: member.connected ? member.status : "lost" as const,
      })),
      ...(party.last ? { last: party.last } : {}),
      now: this.now(),
    };
  }
}

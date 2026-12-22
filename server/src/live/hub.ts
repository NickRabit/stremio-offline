import { randomBytes } from "node:crypto";
import type { LiveCommand, LivePlay, LiveReply, LiveResult, LiveState } from "./messages.js";

export const LIVE_PROTOCOL = 1;
const HEARTBEAT_MS = 20_000;
const PROBE_MS = 1_500;
const COMMAND_MS = 5_000;
const MAX_STREAMS = 200;
const MAX_STREAMS_PER_SESSION = 4;
const MAX_BUFFERED = 64 * 1024;

/** The open response as the hub uses it, so a test can stand in for it. */
export interface LiveSink {
  write(chunk: string): void;
  end(): void;
  destroy(): void;
  buffered(): number;
}

export interface LiveOwner { userId: string; sid: string }

interface Connection {
  owner: LiveOwner;
  sink: LiveSink;
  /** Whether the request that opened the stream would still be answered. */
  current(): boolean;
  receiver?: string;
  watch?: string;
  party?: PartySeat;
}

/** A member of a party on this stream; `closed` runs once it no longer hears anything. */
export interface PartySeat { memberId: string; closed(): void }

interface Receiver {
  id: string;
  connection: Connection;
  state: LiveState | null;
  stateAt: number;
  /** Whether the television has said what it plays. Until then nobody is told it plays nothing. */
  reported: boolean;
}

interface Pending {
  receiver: Receiver;
  answer: Promise<LiveAnswer>;
  resolve(result: LiveAnswer): void;
}

export type LiveAnswer = LiveResult | "unreachable";

export interface LiveTargetState { reachable: boolean; state: LiveState | null; ageMs: number }

export interface OpenLive {
  owner: LiveOwner;
  sink: LiveSink;
  current(): boolean;
  /** The device id of the television this stream makes playable. */
  receiver?: string;
  /** The device id of the television this stream follows. The caller checked whose it is. */
  watch?: string;
  /** The place in a party this stream speaks for. A new stream takes it over from the old one. */
  party?: PartySeat;
}

/**
 * The live connections between a phone and a television of one account. Everything here lives in
 * memory and is rebuilt by the devices reconnecting; nothing is ever written. The hub passes
 * messages on, it does not decide what an account may open: the caller checks a title before a
 * command is sent, and the television starts it through the ordinary routes.
 */
export class LiveHub {
  private readonly connections = new Set<Connection>();
  private readonly receivers = new Map<string, Receiver>();
  private readonly pending = new Map<string, Pending>();
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(private readonly now: () => number = Date.now) {
    this.heartbeat = setInterval(() => this.beat(), HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  /** Answers the function that forgets the stream, or nothing when there is no room for it. */
  open(input: OpenLive): (() => void) | undefined {
    if (this.closed) return undefined;
    const own = [...this.connections].filter((entry) => entry.owner.sid === input.owner.sid);
    if (own.length >= MAX_STREAMS_PER_SESSION) this.drop(own[0]!);
    if (this.connections.size >= MAX_STREAMS) return undefined;
    const connection: Connection = {
      owner: input.owner,
      sink: input.sink,
      current: input.current,
      ...(input.receiver ? { receiver: input.receiver } : {}),
      ...(input.watch ? { watch: input.watch } : {}),
      ...(input.party ? { party: input.party } : {}),
    };
    this.connections.add(connection);
    this.send(connection, "hello", { protocol: LIVE_PROTOCOL });
    if (input.receiver) {
      const before = this.receivers.get(input.receiver);
      const same = before?.connection.owner.userId === input.owner.userId;
      this.receivers.set(input.receiver, {
        id: input.receiver, connection,
        state: same ? before!.state : null, stateAt: same ? before!.stateAt : 0, reported: same && before!.reported,
      });
      if (before) this.drop(before.connection);
      this.watched(input.receiver);
    }
    if (input.party) {
      for (const other of [...this.connections]) {
        if (other === connection || other.party?.memberId !== input.party.memberId) continue;
        delete other.party;
        this.drop(other);
      }
    }
    if (input.watch) {
      this.send(connection, "target", this.targetState(input.owner.userId, input.watch));
      this.watched(input.watch);
    }
    return () => this.drop(connection);
  }

  /** Which of the devices answer right now, with what each is playing. */
  async probe(userId: string, ids: readonly string[]): Promise<Map<string, LiveTargetState>> {
    const answers = await Promise.all(ids.map((id) => {
      const receiver = this.receiverOf(userId, id);
      return receiver ? this.ask(receiver, "probe", { id: randomBytes(12).toString("base64url") }, PROBE_MS) : "unreachable";
    }));
    return new Map(ids.map((id, index) => [
      id, answers[index] === "here" ? this.targetState(userId, id) : { reachable: false, state: null, ageMs: 0 },
    ]));
  }

  /** Tells one member of a party; a member whose stream is away hears nothing. */
  tell(memberId: string, event: string, data: unknown): void {
    for (const connection of [...this.connections]) if (connection.party?.memberId === memberId) this.send(connection, event, data);
  }

  /** Ends the stream of a member that is no longer one. */
  release(memberId: string): void {
    this.dropWhere((entry) => entry.party?.memberId === memberId);
  }

  /** Asks a television to take a place in a party. It redeems the nonce itself. */
  invite(userId: string, id: string, message: { id: string; nonce: string; from: string | null; replace?: true }): Promise<LiveAnswer> {
    return this.command(userId, id, "join", message);
  }

  play(userId: string, id: string, play: LivePlay, from: string | null): Promise<LiveAnswer> {
    const { commandId, ...rest } = play;
    return this.command(userId, id, "play", { ...rest, id: commandId, from });
  }

  control(userId: string, id: string, command: LiveCommand): Promise<LiveAnswer> {
    const { commandId, ...rest } = command;
    return this.command(userId, id, "command", { ...rest, id: commandId });
  }

  private async command<T extends { id: string }>(userId: string, id: string, event: string, message: T): Promise<LiveAnswer> {
    const receiver = this.receiverOf(userId, id);
    if (!receiver) return "unreachable";
    const answer = await this.ask(receiver, event, message, COMMAND_MS);
    // Silence means the connection only looks alive: it is closed, and a television that is there
    // after all opens a new one.
    if (answer === "unreachable") this.drop(receiver.connection);
    return answer;
  }

  /** The television answered a probe or a command. False when it is not the live receiver, or when
   *  nobody waits for the answer any more: the state in it may be older than one already here. */
  reply(owner: LiveOwner, id: string, reply: LiveReply): boolean {
    const receiver = this.receiverFor(owner, id);
    if (!receiver) return false;
    const asked = this.pending.get(`${id}\0${reply.id}`);
    if (asked?.receiver !== receiver) return false;
    this.setState(receiver, reply.state);
    asked.resolve(reply.result);
    return true;
  }

  report(owner: LiveOwner, id: string, state: LiveState | null): boolean {
    const receiver = this.receiverFor(owner, id);
    if (!receiver) return false;
    this.setState(receiver, state);
    return true;
  }

  dropSession(sid: string): void {
    this.dropWhere((entry) => entry.owner.sid === sid);
  }

  dropUser(userId: string): void {
    this.dropWhere((entry) => entry.owner.userId === userId);
  }

  /** Ends every stream whose request would no longer be answered. */
  recheck(): void {
    this.dropWhere((entry) => !entry.current());
  }

  size(): { streams: number; receivers: number } {
    return { streams: this.connections.size, receivers: this.receivers.size };
  }

  /** Before the shutdown drain: an open stream would otherwise hold it to its limit, and a client
   *  that reconnects while the listener still answers would hold it again. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const connection of [...this.connections]) {
      this.send(connection, "restart", {});
      this.drop(connection);
    }
  }

  private beat(): void {
    this.recheck();
    for (const connection of [...this.connections]) this.write(connection, ": alive\n\n");
  }

  private receiverOf(userId: string, id: string): Receiver | undefined {
    const receiver = this.receivers.get(id);
    if (!receiver || receiver.connection.owner.userId !== userId) return undefined;
    if (!receiver.connection.current()) {
      this.drop(receiver.connection);
      return undefined;
    }
    return receiver;
  }

  private receiverFor(owner: LiveOwner, id: string): Receiver | undefined {
    const receiver = this.receiverOf(owner.userId, id);
    return receiver?.connection.owner.sid === owner.sid ? receiver : undefined;
  }

  /** One question to a television. The same question asked twice shares one answer. */
  private ask(receiver: Receiver, event: string, message: { id: string }, limitMs: number): Promise<LiveAnswer> {
    const key = `${receiver.id}\0${message.id}`;
    const asked = this.pending.get(key);
    if (asked) return asked.answer;
    let resolve!: (result: LiveAnswer) => void;
    const answer = new Promise<LiveAnswer>((settle) => {
      resolve = (result) => {
        clearTimeout(timer);
        this.pending.delete(key);
        settle(result);
      };
    });
    const timer = setTimeout(() => resolve("unreachable"), limitMs);
    timer.unref?.();
    this.pending.set(key, { receiver, answer, resolve });
    this.send(receiver.connection, event, message);
    return answer;
  }

  private setState(receiver: Receiver, state: LiveState | null): void {
    receiver.state = state;
    receiver.stateAt = this.now();
    receiver.reported = true;
    this.publish(receiver.id);
  }

  private targetState(userId: string, id: string): LiveTargetState {
    const receiver = this.receivers.get(id);
    if (!receiver?.reported || receiver.connection.owner.userId !== userId) return { reachable: false, state: null, ageMs: 0 };
    return { reachable: true, state: receiver.state, ageMs: receiver.state ? Math.max(0, this.now() - receiver.stateAt) : 0 };
  }

  private publish(id: string): void {
    for (const connection of [...this.connections]) {
      if (connection.watch === id) this.send(connection, "target", this.targetState(connection.owner.userId, id));
    }
  }

  /** Tells the television whether anybody follows it, so it reports only while somebody does. */
  private watched(id: string): void {
    const receiver = this.receivers.get(id);
    if (!receiver) return;
    const { userId } = receiver.connection.owner;
    const on = [...this.connections].some((entry) => entry.watch === id && entry.owner.userId === userId);
    this.send(receiver.connection, "watched", { on });
  }

  private send(connection: Connection, event: string, data: unknown): void {
    this.write(connection, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  private write(connection: Connection, chunk: string): void {
    if (!this.connections.has(connection)) return;
    if (connection.sink.buffered() > MAX_BUFFERED) return this.drop(connection, true);
    connection.sink.write(chunk);
  }

  private dropWhere(match: (connection: Connection) => boolean): void {
    for (const connection of [...this.connections]) if (match(connection)) this.drop(connection);
  }

  private drop(connection: Connection, stuck = false): void {
    if (!this.connections.delete(connection)) return;
    if (stuck) connection.sink.destroy(); else connection.sink.end();
    for (const entry of [...this.pending.values()]) {
      if (entry.receiver.connection === connection) entry.resolve("unreachable");
    }
    if (connection.receiver && this.receivers.get(connection.receiver)?.connection === connection) {
      this.receivers.delete(connection.receiver);
      this.publish(connection.receiver);
    }
    if (connection.watch) this.watched(connection.watch);
    connection.party?.closed();
  }
}

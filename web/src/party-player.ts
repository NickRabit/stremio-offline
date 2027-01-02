import { useEffect, useRef, useState, type RefObject } from "react";
import { reportForParty } from "./api";
import { useParty } from "./Party";
import { PartyDriver, partyPosition, sameTitle, type PartyPlayer } from "./party-sync";
import type { LiveTitle, PartyStatus, PartyView } from "./types";

const TICK_MS = 250;
const REPORT_AGAIN_MS = 2_000;
/** A late joiner opens the film this far ahead and waits there for the others. */
const LATE_S = 4;
/** Somebody who only lost the connection is nobody to be in step with. */
const aloneIn = (party: PartyView) => party.members.every((member) => member.you || member.status === "lost");
/** Seconds. Two files of the same cut hardly differ in length. */
const CUT_S = 5;

/** Safari and every browser on an iPhone. */
export const startsAfterTouch = (userAgent: string): boolean => /AppleWebKit/.test(userAgent) && !/Chrome|Chromium|Android/.test(userAgent);

export interface PartySeat {
  /** Null when this player is not the one that follows the party. */
  party: PartyView | null;
  /** The browser wants a touch before it plays. */
  touchNeeded: boolean;
  touched(): void;
  /** Paused or left behind on purpose, while the others go on. */
  apart: boolean;
  /** Names the two lengths when this version of the film is not as long as the host's. */
  otherCut: string;
  /** What Play and Pause should show: what the party is doing, not a picture that waits. */
  paused: boolean;
  startAt(handed?: number): number | undefined;
  toggle(): void;
  /** `from` is the party as it was when the viewer asked; somebody else's newer move wins. */
  seek(position: number, from: PartyView): Promise<void>;
  /** Nothing comes back when the party did not move on; the viewer has been told why. */
  next: (() => Promise<true | undefined>) | undefined;
  opened(): void;
}

/** Whether somebody else moved the film since `from`. A step made meanwhile by this viewer, or a wait
 *  for a slow device, does not stand in the way of the next step. */
const overtaken = (from: PartyView, now: PartyView): boolean => {
  if (from.id !== now.id || !sameTitle(from.own.title, now.own.title)) return true;
  if (from.timeline.revision === now.timeline.revision || from.last?.seq === now.last?.seq) return false;
  return now.last?.by !== now.members.find((member) => member.you)?.name;
};

/** Ties one player to the party: the time line drives it, and its viewer drives the time line. */
export function usePartySeat(player: RefObject<PartyPlayer>, { open, source, titles, duration }: {
  open: boolean; source: string | undefined; titles: Array<LiveTitle | null | undefined>; duration: number;
}): PartySeat {
  const value = useParty();
  const mine = open && value.owns(titles);
  const party = mine ? value.party : null;
  const [touchNeeded, setTouchNeeded] = useState(false);
  const [apart, setApart] = useState(false);
  const latest = useRef({ player, value, party, duration });
  latest.current = { player, value, party, duration };
  const sent = useRef({ key: "", at: 0 });
  const status = useRef<PartyStatus>("loading");
  const driverRef = useRef<PartyDriver | null>(null);

  const send = (next: PartyStatus) => {
    status.current = next;
    const { value: { report }, party: view, duration: length } = latest.current;
    if (!view) return;
    const key = `${view.timeline.revision} ${next} ${Math.round(length)}`;
    // Reports may overtake each other on the way, so what the server shows is what counts.
    const known = view.members.find((member) => member.you)?.status === next;
    if (sent.current.key === key && (known || performance.now() - sent.current.at < REPORT_AGAIN_MS)) return;
    const now = performance.now();
    // The same thing again only after a while, when the last attempt got lost.
    if (sent.current.key === `? ${key}` && now - sent.current.at < REPORT_AGAIN_MS) return;
    sent.current = { key: `? ${key}`, at: now };
    void report(next, length || undefined).then(
      () => { if (sent.current.key === `? ${key}`) sent.current = { key, at: now }; }, () => undefined);
  };

  // The time line of a title nobody follows here any more must not move this player.
  useEffect(() => {
    if (!mine) return;
    const ask = <K extends keyof PartyPlayer>(name: K) => ((...args: unknown[]) =>
      (latest.current.player.current[name] as (...args: unknown[]) => unknown)(...args)) as PartyPlayer[K];
    const driver = new PartyDriver({
      player: {
        position: ask("position"), busy: ask("busy"), failed: ask("failed"), ready: ask("ready"), paused: ask("paused"), ended: ask("ended"), direct: ask("direct"), covers: ask("covers"),
        play: ask("play"), pause: ask("pause"), seek: ask("seek"), setRate: ask("setRate"), mustPlayFirst: ask("mustPlayFirst"),
      },
      now: () => latest.current.value.now(), report: send, onTouchNeeded: setTouchNeeded,
      anchor: (status, position) => { void latest.current.value.report(status, undefined, position).catch(() => undefined); },
    });
    driverRef.current = driver;
    sent.current = { key: "", at: 0 };
    const detach = value.attach();
    const timer = setInterval(() => driver.tick(), TICK_MS);
    return () => {
      clearInterval(timer);
      driver.stop();
      driverRef.current = null;
      // The party is over for this device while the picture only waited to be in step.
      const { value: { party: left }, player: { current: here } } = latest.current;
      if (!left && openRef.current && running.current && here.paused() && !here.ended() && !here.failed()) void here.play().catch(() => undefined);
      setApart(false);
      setTouchNeeded(false);
      detach();
    };
  }, [mine]);
  const line = party?.timeline;
  const openRef = useRef(open);
  openRef.current = open;
  /** Whether the film was meant to run here, as long as the party was. */
  const running = useRef(false);
  if (line) running.current = line.state !== "paused" && !apart;
  const alone = party ? aloneIn(party) : false;
  useEffect(() => { if (driverRef.current) driverRef.current.alone = alone; }, [mine, alone]);
  useEffect(() => { if (line) driverRef.current?.follow(line); }, [mine, line?.revision, line?.state, line?.position, line?.at]);

  // Not in the cleanup: the last report of the film leaves in one, and still belongs to the party.
  const id = party?.id;
  useEffect(() => { reportForParty(id); }, [id]);
  useEffect(() => () => reportForParty(undefined), []);

  // Something else was opened here, so this device no longer follows.
  useEffect(() => {
    if (open && source && value.party && !mine && value.owns([value.party.own.title])) value.closed(false);
  }, [open, source]);

  const canControl = party?.canControl === true;
  const leaveAlone = (on: boolean) => { setApart(on); driverRef.current?.setApart(on); };
  return {
    party, touchNeeded, apart,
    touched: () => driverRef.current?.touched(),
    otherCut: party?.duration && duration && !party.host && Math.abs(party.duration - duration) > CUT_S
      ? `${Math.round(party.duration)} ${Math.round(duration)}` : "",
    paused: line?.state === "paused",
    startAt: (handed) => {
      const now = latest.current;
      if (!now.party) return undefined;
      const { timeline } = now.party;
      const at = partyPosition(timeline, now.value.now());
      // Nobody is ahead to catch up with, and the line may have run on without the picture.
      if (aloneIn(now.party)) return handed ?? driverRef.current?.ownPlace(timeline.revision) ?? at;
      return timeline.state === "playing" ? at + LATE_S : at;
    },
    toggle: () => {
      if (!party) return;
      if (apart) { leaveAlone(false); return; }
      if (!canControl) { leaveAlone(true); player.current.pause(); return; }
      void value.send({ action: party.timeline.state === "paused" ? "resume" : "pause" }).catch(() => undefined);
    },
    seek: async (position, from) => {
      if (party && canControl && !overtaken(from, party)) await value.send({ action: "seek", revision: party.timeline.revision, position }).catch(() => undefined);
    },
    next: party?.next && canControl
      ? () => value.send({ action: "next", revision: party.timeline.revision }).then(() => true as const, () => undefined)
      : undefined,
    opened: () => driverRef.current?.opened(),
  };
}

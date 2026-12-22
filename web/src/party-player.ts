import { useEffect, useRef, useState, type RefObject } from "react";
import { reportForParty } from "./api";
import { useParty } from "./Party";
import { PartyDriver, partyPosition, type PartyPlayer } from "./party-sync";
import type { LiveTitle, PartyStatus, PartyView } from "./types";

const TICK_MS = 250;
const REPORT_AGAIN_MS = 2_000;
/** A late joiner opens the film this far ahead and waits there for the others. */
const LATE_S = 4;
const CUT = 0.01;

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
  /** This version of the film is not as long as the host's. */
  otherCut: boolean;
  /** What Play and Pause should show: what the party is doing, not a picture that waits. */
  paused: boolean;
  startAt(): number | undefined;
  toggle(): void;
  seek(position: number): Promise<void>;
  next: (() => Promise<boolean>) | undefined;
  opened(): void;
}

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
    if (sent.current.key === key) return;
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
    });
    driverRef.current = driver;
    sent.current = { key: "", at: 0 };
    const detach = value.attach();
    const timer = setInterval(() => driver.tick(), TICK_MS);
    return () => {
      clearInterval(timer);
      driver.stop();
      driverRef.current = null;
      setApart(false);
      setTouchNeeded(false);
      detach();
    };
  }, [mine]);
  const line = party?.timeline;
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
    otherCut: Boolean(party?.duration && duration && Math.abs(party.duration - duration) / party.duration > CUT),
    paused: line?.state === "paused",
    startAt: () => {
      const now = latest.current;
      if (!now.party) return undefined;
      const { timeline } = now.party;
      const at = partyPosition(timeline, now.value.now());
      return timeline.state === "playing" ? at + LATE_S : at;
    },
    toggle: () => {
      if (!party) return;
      if (apart) { leaveAlone(false); return; }
      if (!canControl) { leaveAlone(true); player.current.pause(); return; }
      void value.send({ action: party.timeline.state === "paused" ? "resume" : "pause" }).catch(() => undefined);
    },
    seek: async (position) => {
      if (party && canControl) await value.send({ action: "seek", revision: party.timeline.revision, position }).catch(() => undefined);
    },
    next: party?.next && canControl ? async () => {
      await value.send({ action: "next", revision: party.timeline.revision }).catch(() => undefined);
      return true;
    } : undefined,
    opened: () => driverRef.current?.opened(),
  };
}

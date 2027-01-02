import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Airplay, Pause, Play, RotateCcw, RotateCw, X } from "lucide-react";
import type { AirPlayFilm, AirPlayReturn } from "./airplay";
import { api } from "./api";
import { report } from "./diagnostics";
import { useDialogFocus } from "./dialog-focus";
import { mediaSession } from "./player-media-session";
import { useDialogViewport } from "./dialog-viewport";
import { t } from "./i18n";
import { onTouchApple, Standing, textAt, withoutTexts, type AirPlayVideo, type TelevisionSession } from "./safari-airplay";
import type { Track } from "./types";

/** A television without HDR says nothing when it refuses an HDR film with subtitles. It only never starts. */
const REFUSED_AFTER_S = 8;
/** The film refused is one the television was given: at least this much of it. */
const TOOK_S = 5;
/** The server may hold a piece of the film for a minute. */
const STANDS_S = 65;
/** Good playing after which a new break gets its own repair. */
const STEADY_S = 30;
/** How long the list of televisions may stay open before the film behind it is stopped. */
const CHOOSING_S = 60;
/** A new stream may reach the television it is meant for only once it plays. */
const HANDING_S = 6;
/** The same for a television the browser says nothing of, which the server has to see first. */
const HANDING_UNSAID_S = 12;
/** A television that goes away may say it paused first. */
const GOING_MS = 3000;
const SEEK_PAUSE_MS = 500;
/** The film stands here this long once a television has been chosen and not yet said anything. */
const WAITS_S = 2;
/** A television that reads the film while it moves here as well, and keeps doing so, plays it. */
const TAKEN_AFTER_MS = 4000;
/** A television that takes any film may need this long to begin. */
const BEGINS_S = 20;
/** The browser does not name the television, so what one refused counts for all of them, for a day. */
const REFUSED_KEY = "stremio-offline:airplay-without-hdr", REFUSED_FOR_MS = 24 * 60 * 60_000;
const withoutHdr = () => { try { return Date.now() - Number(localStorage.getItem(REFUSED_KEY) ?? 0) < REFUSED_FOR_MS; } catch { return false; } };
const rememberRefusal = () => { try { localStorage.setItem(REFUSED_KEY, String(Date.now())); } catch { /* It is only asked again. */ } };
export const forgetTelevision = () => { try { localStorage.removeItem(REFUSED_KEY); } catch { /* Nothing was kept. */ } };

const clock = (seconds: number) => {
  const all = Math.max(0, Math.floor(seconds)), part = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(all / 3600);
  return `${hours ? `${hours}:${part(Math.floor(all / 60) % 60)}` : Math.floor(all / 60)}:${part(all % 60)}`;
};

/** What the keys of the phone, of the computer and of the television's remote may ask for. */
export interface TelevisionControls { play: () => void; pause: () => void; seek: (at: number) => void; sleep: () => void }

interface Wish { at: number; sound: number; wanted: string | null; ordinary: boolean; bare?: boolean }

export function SafariTelevision({ film, sounds, soundLabel, controlsRef, onPlace, onDone }: {
  film: AirPlayFilm; sounds: Track[]; soundLabel: (track: Track) => string;
  controlsRef?: RefObject<TelevisionControls | null>;
  /** The place in the film and whether it stands, for the player that saves it. */
  onPlace: (place: number, paused: boolean) => void;
  onDone: (answer: AirPlayReturn) => void;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  const videoRef = useRef<AirPlayVideo>(null);
  const [stage, setStage] = useState<"preparing" | "choosing" | "playing" | "failed" | "returning">("preparing");
  const [session, setSession] = useState<TelevisionSession | null>(null);
  const [wish, setWish] = useState<Wish>({ at: film.position, sound: film.sound, wanted: film.texts?.wanted ?? null, ordinary: false });
  const [meant, setMeant] = useState(true);
  const [place, setPlace] = useState(film.position);
  const [dragged, setDragged] = useState<number | null>(null);
  const [lacking, setLacking] = useState(false);
  const [waits, setWaits] = useState(false);
  const [sure, setSure] = useState(true);

  const now = useRef({ stage, session, wish, meant, place });
  now.current = { stage, session, wish, meant, place };
  const turn = useRef(0);
  const done = useRef(false);
  const ready = useRef(false);
  const again = useRef(0);
  /** Until when the film plays here, waiting for the television. */
  const handingUntil = useRef<number | null>(null);
  /** The television has had the film and was not seen to leave. */
  const linked = useRef(false);
  const played = useRef(false);
  /** The list has been opened, so the sound may be elsewhere without anybody saying so. */
  const listed = useRef(false);
  /** What a television had read of this stream before the list was opened. Not known after it has left. */
  const before = useRef<{ asked: number; took: number } | null>({ asked: 0, took: 0 });
  /** Since when a television has been reading this stream. */
  const seen = useRef<number | null>(null);
  /** Only the server knows of this television. */
  const unnamed = useRef(false);
  const slider = useRef<HTMLInputElement>(null);
  /** The element holds the stream of the current session. What the one before it says no longer counts. */
  const attached = useRef(false);
  /** This stream has moved on the television, so what stops it now is not a refusal. */
  const moved = useRef(false);
  const from = useRef<number | null>(null);
  const steady = useRef(0);
  const asking = useRef(false);
  const pausedOutside = useRef(0);
  const seeking = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const standing = useRef(new Standing());
  const began = useRef(Date.now());
  const steps = useRef<string[]>([]);
  const step = (what: string) => { if (steps.current.length < 60) steps.current.push(`${((Date.now() - began.current) / 1000).toFixed(1)} ${what}`); };
  const tell = () => { if (steps.current.length) report("INFO", "AirPlay from the browser", { steps: steps.current.join(", ") }); };

  const wireless = () => videoRef.current?.webkitCurrentPlaybackTargetIsWireless === true;
  const offset = () => { const held = now.current.session; return held && !held.whole && held.mode !== "direct" ? held.streamStart ?? held.offset : 0; };
  const settle = (at: number) => { now.current.place = at; setPlace(at); };
  const pass = (next: typeof stage) => { now.current.stage = next; setStage(next); };
  const intend = (plays: boolean) => { now.current.meant = plays; setMeant(plays); };
  const fail = () => {
    release();
    attached.current = false;
    ready.current = false;
    handingUntil.current = null;
    videoRef.current?.pause();
    onPlace(now.current.place, true);
    tell();
    pass("failed");
  };

  const release = () => {
    const id = now.current.session?.id;
    now.current.session = null;
    setSession(null);
    if (id) void api.stopPlayback(id).catch(() => undefined);
  };

  const prepare = async (next: Wish) => {
    const mine = ++turn.current;
    clearTimeout(seeking.current);
    seeking.current = undefined;
    ready.current = false;
    attached.current = false;
    moved.current = false;
    from.current = null;
    steady.current = 0;
    handingUntil.current = null;
    seen.current = null;
    before.current = { asked: 0, took: 0 };
    now.current.wish = next;
    setWish(next);
    settle(next.at);
    if (now.current.stage !== "playing") pass("preparing");
    standing.current.forget();
    videoRef.current?.pause();
    release();
    step(`prepare ${Math.round(next.at)}${next.wanted === null ? "" : " with subtitles"}${next.ordinary ? " ordinary" : ""}`);
    try {
      const made = await api.startForTelevision(film.source!.sourceId, {
        time: next.at, audioTrack: next.sound, ordinaryPicture: next.ordinary,
        ...(film.texts ? { texts: { ...film.texts, wanted: next.wanted } } : {}),
      });
      const video = videoRef.current;
      if (mine !== turn.current || done.current || !video) { void api.stopPlayback(made.id).catch(() => undefined); return; }
      now.current.session = made;
      setSession(made);
      const hdr = Boolean(made.playing?.hdr);
      const bare = next.bare || (hdr && next.wanted === null);
      setLacking(next.wanted !== null && (bare || !made.texts?.some(({ id }) => id === next.wanted)));
      attached.current = true;
      video.src = bare ? withoutTexts(made.url) : made.url;
      video.load();
    } catch (failure) {
      if (mine !== turn.current || done.current) return;
      step("not prepared");
      if (next.ordinary) { void prepare({ ...next, ordinary: false, bare: true }); return; }
      report("WARN", "AirPlay from the browser could not start", { reason: failure instanceof Error ? failure.message : String(failure) });
      fail();
    }
  };

  /** An HDR film together with subtitles is refused by every screen without HDR, this one included. */
  const ordinaryFor = (wanted: string | null) => wanted !== null && (withoutHdr() || !window.matchMedia?.("(dynamic-range: high)").matches);

  const showText = () => {
    const video = videoRef.current, held = now.current.session;
    if (!video || !held) return;
    const index = textAt(video.textTracks, held.texts ?? [], now.current.wish.wanted);
    for (let n = 0; n < video.textTracks.length; n += 1) video.textTracks[n]!.mode = n === index ? "showing" : "disabled";
  };

  const play = () => {
    const mine = turn.current;
    void videoRef.current?.play().catch(() => {
      if (mine !== turn.current || done.current) return;
      step("play refused");
      if (now.current.stage === "playing" && ready.current && videoRef.current?.paused) { intend(false); onPlace(now.current.place, true); }
    });
  };

  const loaded = () => {
    const video = videoRef.current, held = now.current.session;
    if (!video || !held) return;
    ready.current = true;
    step("open");
    const at = now.current.place - offset();
    // The viewer has moved back meanwhile, to before the start of what was made.
    if (at < -1 && now.current.place !== now.current.wish.at) { void prepare({ ...now.current.wish, at: now.current.place }); return; }
    if (at > 0.5) video.currentTime = at;
    if (held.mode === "direct" && video.audioTracks && video.audioTracks.length > 1) {
      for (let n = 0; n < video.audioTracks.length; n += 1) video.audioTracks[n]!.enabled = n === now.current.wish.sound;
    }
    showText();
    if (wireless()) taken();
    else if (linked.current && now.current.meant) {
      pass("preparing");
      handingUntil.current = Date.now() + (unnamed.current ? HANDING_UNSAID_S : HANDING_S) * 1000;
      standing.current.forget();
      play();
    } else pass("choosing");
  };

  /** The television has the film. Seen only by the server, it has been playing for a while already. */
  const taken = (unsaid = false) => {
    const video = videoRef.current;
    if (!video || !ready.current) return;
    if (now.current.stage !== "playing") step(unsaid ? "television unsaid" : "television");
    if (unsaid) settle(video.currentTime + offset());
    showText();
    handingUntil.current = null;
    linked.current = true;
    unnamed.current = unsaid;
    played.current = true;
    pass("playing");
    if (Math.abs(video.currentTime + offset() - now.current.place) > 1.5) video.currentTime = now.current.place - offset();
    standing.current.forget();
    from.current = video.currentTime;
    if (now.current.meant) play(); else video.pause();
  };

  const wirelessChanged = () => {
    if (done.current) return;
    step(`wireless ${wireless()}`);
    if (now.current.stage === "returning") { if (!wireless()) { linked.current = false; finish(); } return; }
    if (wireless()) { taken(); return; }
    if (now.current.stage !== "playing" || !ready.current) return;
    step("television gone");
    linked.current = false;
    listed.current = false;
    before.current = null;
    if (Date.now() - pausedOutside.current < GOING_MS) intend(true);
    videoRef.current?.pause();
    onPlace(now.current.place, true);
    pass("choosing");
  };

  /** A television was chosen, the film no longer moves here, and WebKit has not said that the television has it. */
  const waiting = () => {
    const video = videoRef.current;
    return handingUntil.current !== null && Boolean(video) && !video!.paused && standing.current.seconds(video!.currentTime, Date.now()) >= WAITS_S;
  };

  /** Only a television that stays silent is remembered. An error or a broken conversion says nothing of it. */
  const refused = (why: string, silent = false) => {
    const { wish: asked, session: held } = now.current;
    const at = now.current.place;
    step(why);
    const hdr = Boolean(held?.playing?.hdr) && !moved.current;
    if (hdr && !asked.ordinary && !asked.bare && asked.wanted !== null) {
      if (silent) rememberRefusal();
      void prepare({ ...asked, at, ordinary: held?.ordinaryPicture === true, bare: held?.ordinaryPicture !== true });
    } else if (hdr && !asked.ordinary && held?.ordinaryPicture) void prepare({ ...asked, at, ordinary: true });
    else if (again.current < 1) { again.current += 1; void prepare({ ...asked, at }); }
    else fail();
  };

  const pick = () => {
    const video = videoRef.current;
    if (!video?.webkitShowPlaybackTargetPicker) return;
    if (now.current.stage !== "playing" && !wireless()) {
      // WebKit hands over only the film it takes for the one playing, and a film without a sound is never that one.
      intend(true);
      // Opened again, perhaps to leave a television that has read some of the film already.
      if (handingUntil.current !== null) { before.current = null; seen.current = null; }
      handingUntil.current = Date.now() + CHOOSING_S * 1000;
      standing.current.forget();
      play();
    }
    step("list");
    listed.current = true;
    video.webkitShowPlaybackTargetPicker();
  };

  const seek = (at: number) => {
    const held = now.current.session, video = videoRef.current;
    const end = Math.max(0, film.duration - 1), to = Math.min(Math.max(0, at), end);
    settle(to);
    if (!held || !video) return;
    standing.current.forget();
    step(`move ${Math.round(to)}`);
    if (held.mode !== "direct" && !held.whole) {
      // Each such move is a new conversion, so a row of quick steps makes one.
      clearTimeout(seeking.current);
      seeking.current = setTimeout(() => void prepare({ ...now.current.wish, at: now.current.place }), SEEK_PAUSE_MS);
    } else if (ready.current) { video.currentTime = to; from.current = to; }
    onPlace(to, !now.current.meant);
  };

  const toggle = () => {
    const next = !now.current.meant;
    intend(next);
    standing.current.forget();
    if (next) play(); else videoRef.current?.pause();
    onPlace(now.current.place, !next);
  };

  /** What the phone and the television say about the film. */
  const publish = (plays: boolean) => {
    if (now.current.stage !== "playing") step(`${plays ? "plays" : "stands"} ${Math.round(videoRef.current?.currentTime ?? 0)}`);
    const session = mediaSession();
    if (session) session.playbackState = plays ? "playing" : "paused";
  };

  /** The television's own remote, or the keys of the computer. */
  const outside = (plays: boolean) => {
    const video = videoRef.current;
    if (!video || now.current.stage !== "playing" || !ready.current || video.ended || now.current.meant === plays) return;
    step(plays ? "played there" : "paused there");
    if (!plays) pausedOutside.current = Date.now();
    intend(plays);
    standing.current.forget();
    onPlace(now.current.place, !plays);
  };

  const sleep = () => {
    step("sleep");
    intend(false);
    handingUntil.current = null;
    videoRef.current?.pause();
    onPlace(now.current.place, true);
  };

  const chooseSound = (sound: number) => {
    again.current = 0;
    void prepare({ ...now.current.wish, at: now.current.place, sound });
  };

  const chooseText = (wanted: string | null) => {
    const { session: held, wish: asked } = now.current;
    again.current = 0;
    const inside = held?.texts?.some(({ id }) => id === wanted) ?? false;
    const hdr = Boolean(held?.playing?.hdr) || (asked.ordinary && held?.ordinaryPicture === true);
    // The list of an HDR film differs with and without subtitles, and a film played as it is has none of its own.
    if (!held || asked.bare || (hdr && (asked.wanted === null) !== (wanted === null)) || (wanted !== null && (held.mode === "direct" || !inside))) {
      void prepare({ at: now.current.place, sound: asked.sound, wanted, ordinary: ordinaryFor(wanted) });
      return;
    }
    now.current.wish = { ...asked, wanted };
    setWish(now.current.wish);
    setLacking(false);
    showText();
  };

  const finish = (ended = false) => {
    if (done.current) return;
    // A page cannot take the sound of an iPhone back. Only the list can, and it needs this film for it.
    if (!ended && onTouchApple() && now.current.stage !== "returning" && (linked.current || listed.current || wireless())) {
      step(`returning ${Math.round(videoRef.current?.currentTime ?? 0)}${wireless() ? " wireless" : ""}`);
      turn.current += 1;
      clearTimeout(seeking.current);
      seeking.current = undefined;
      handingUntil.current = null;
      setSure(linked.current || wireless());
      pass("returning");
      videoRef.current?.pause();
      onPlace(now.current.place, true);
      tell();
      return;
    }
    done.current = true;
    turn.current += 1;
    clearTimeout(seeking.current);
    const video = videoRef.current;
    if (video) step(`texts ${[...Array(video.textTracks.length).keys()].map((n) => `${video.textTracks[n]!.mode === "showing" ? "+" : "-"}${video.textTracks[n]!.label}`).join("|") || "none"}`);
    if (video) step(`${ended ? "end" : "back"} ${Math.round(video.currentTime)}${video.paused ? " paused" : ""}${wireless() ? " wireless" : ""}`);
    tell();
    video?.pause();
    if (video) { video.removeAttribute("src"); video.load(); }
    release();
    onDone({ position: now.current.place, playing: now.current.meant && (played.current || film.playing), sound: now.current.wish.sound, ended, subtitle: now.current.wish.wanted });
  };

  useDialogFocus(overlay, () => finish());
  useDialogViewport(overlay);

  useEffect(() => {
    if (!controlsRef) return;
    const onTelevision = () => now.current.stage === "playing";
    controlsRef.current = {
      play: () => { if (onTelevision() && !now.current.meant) toggle(); },
      pause: () => { if (!onTelevision()) videoRef.current?.pause(); else if (now.current.meant) toggle(); },
      seek: (at) => { if (onTelevision()) seek(at); },
      sleep,
    };
    return () => { controlsRef.current = null; };
  });

  // React calls every step of a drag a change. The browser's own event comes once, when the slider is let go.
  useEffect(() => {
    const input = slider.current;
    if (!input) return;
    const letGo = () => { setDragged(null); seek(Number(input.value)); };
    input.addEventListener("change", letGo);
    return () => { input.removeEventListener("change", letGo); setDragged(null); };
  }, [stage]);

  // The button that was pressed may be gone, and the keys would then belong to the player behind.
  useEffect(() => {
    if (!overlay.current?.contains(document.activeElement)) overlay.current?.focus({ preventScroll: true });
  }, [stage]);

  useEffect(() => {
    done.current = false;
    const wanted = film.texts?.wanted ?? null;
    void prepare({ at: film.position, sound: film.sound, wanted, ordinary: ordinaryFor(wanted) });
    const video = videoRef.current;
    video?.addEventListener("webkitcurrentplaybacktargetiswirelesschanged", wirelessChanged);
    // The subtitles of a stream may come to light only once it plays.
    video?.textTracks?.addEventListener?.("addtrack", showText);
    const leaving = () => { const id = now.current.session?.id; if (id) api.stopPlaybackOnUnload(id); };
    window.addEventListener("pagehide", leaving);
    const ping = setInterval(() => {
      const id = now.current.session?.id;
      if (id) void api.pingPlayback(id, { paused: !now.current.meant || now.current.stage !== "playing" }).catch(() => undefined);
    }, 30_000);
    /** What a television has read since the list was opened. */
    const fresh = (reads: { asked: number; took: number } = { asked: 0, took: 0 }) => {
      before.current ??= reads;
      return { asked: reads.asked > before.current.asked, took: reads.took > before.current.took };
    };
    /** An Apple TV refuses an HDR film with subtitles without a word: its screen stays black and the film stands here. */
    const unheard = (held: TelevisionSession, element: AirPlayVideo) => {
      const hdr = Boolean(held.playing?.hdr) && !now.current.wish.ordinary;
      const stood = standing.current.seconds(element.currentTime, Date.now());
      const mine = turn.current;
      asking.current = true;
      void api.playbackStatus(held.id).then(({ fetched, conversion, television }) => {
        if (mine !== turn.current || done.current || now.current.stage === "playing" || !waiting()) return;
        const { asked } = fresh(television);
        if (conversion === "failed" || conversion === "short") { refused(conversion); return; }
        // A slow server or network looks the same, so a television has to have come for the film.
        if (!asked || stood < (!hdr ? BEGINS_S : fetched === undefined ? REFUSED_AFTER_S * 2 : REFUSED_AFTER_S)) return;
        if (fetched !== undefined && fetched < TOOK_S) return;
        linked.current = true;
        refused("not begun", true);
      }).catch(() => undefined).finally(() => { asking.current = false; });
    };
    /** WebKit may say nothing even of a television that plays (seen on an iPhone with a plain MP4). The server knows who reads. */
    const unsaid = (held: TelevisionSession) => {
      const mine = turn.current;
      asking.current = true;
      void api.playbackStatus(held.id).then(({ television }) => {
        if (mine !== turn.current || done.current || handingUntil.current === null || now.current.stage === "playing" || waiting()) return;
        if (!fresh(television).took) seen.current = null;
        else if (seen.current === null) seen.current = Date.now();
        else if (Date.now() - seen.current >= TAKEN_AFTER_MS) taken(true);
      }).catch(() => undefined).finally(() => { asking.current = false; });
    };
    const look = setInterval(() => {
      const { stage: at, session: held, meant: plays } = now.current, element = videoRef.current;
      if (!element || !held || !ready.current) { setWaits(false); return; }
      const silent = at !== "playing" && waiting();
      setWaits(silent);
      if (silent) {
        if (!asking.current) unheard(held, element);
        if (Date.now() < handingUntil.current! || standing.current.seconds(element.currentTime, Date.now()) < BEGINS_S + 5) return;
      }
      if (at !== "playing" && handingUntil.current !== null && !element.paused && !asking.current) unsaid(held);
      if (handingUntil.current !== null && at !== "playing" && seen.current === null && Date.now() > handingUntil.current) {
        handingUntil.current = null;
        before.current = null;
        element.pause();
        if (at === "preparing") { linked.current = false; step("television gone"); onPlace(now.current.place, true); pass("choosing"); }
      }
      if (at !== "playing" && handingUntil.current !== null) return;
      if (at !== "playing" || !plays || seeking.current !== undefined) { standing.current.forget(); return; }
      if (from.current !== null && element.currentTime > from.current + 1) moved.current = true;
      const stood = standing.current.seconds(element.currentTime, Date.now());
      if (stood === 0 && (steady.current += 1) >= STEADY_S) again.current = 0;
      if (stood >= STANDS_S) { refused("stands"); return; }
      const fussy = Boolean(held.playing?.hdr) && !now.current.wish.ordinary && !moved.current;
      if (!fussy || stood < REFUSED_AFTER_S || asking.current) return;
      // A slow server looks the same, so the film has to have reached the television first.
      const mine = turn.current;
      asking.current = true;
      void api.playbackStatus(held.id).then(({ fetched }) => {
        if (mine !== turn.current || done.current || moved.current || now.current.stage !== "playing" || !now.current.meant) return;
        if (fetched === undefined ? stood >= REFUSED_AFTER_S * 2 : fetched >= TOOK_S) refused("stands", true);
      }).catch(() => undefined).finally(() => { asking.current = false; });
    }, 1000);
    return () => {
      clearInterval(ping); clearInterval(look);
      window.removeEventListener("pagehide", leaving);
      video?.removeEventListener("webkitcurrentplaybacktargetiswirelesschanged", wirelessChanged);
      turn.current += 1;
      clearTimeout(seeking.current);
      release();
    };
  }, []);

  const shown = dragged ?? place;
  const texts = film.texts?.list ?? [];
  return createPortal(<div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("live.playOnTv")}>
    <div className="panel identify-card dialog-split safari-tv-card">
      <div className="identify-head">
        <h2>{film.title || t("live.playOnTv")}</h2>
        <button type="button" className="icon-button" aria-label={t("airplay.continueHere")} title={t("airplay.continueHere")} onClick={() => finish()}><X/></button>
      </div>
      <div className="dialog-body safari-tv">
        <video ref={videoRef} className={`safari-tv-film${stage === "choosing" ? " shown" : ""}`} playsInline preload="auto" x-webkit-airplay="allow" aria-hidden="true" tabIndex={-1}
          onLoadedMetadata={loaded}
          onTimeUpdate={(event) => {
            if (now.current.stage !== "playing" || !ready.current || event.currentTarget.seeking || seeking.current !== undefined) return;
            settle(event.currentTarget.currentTime + offset());
            onPlace(now.current.place, event.currentTarget.paused);
          }}
          onPause={() => { publish(false); outside(false); }}
          onPlay={() => { publish(true); outside(true); }}
          onEnded={() => {
            if (now.current.stage !== "playing" || !attached.current) return;
            // A conversion that broke off looks like the end.
            if (film.duration - now.current.place > 30) refused("short end"); else finish(true);
          }}
          onError={() => { if (attached.current && now.current.stage !== "returning") refused(`error ${videoRef.current?.error?.code ?? ""}`); }}/>
        {stage === "preparing" && <p className="identify-hint" role="status">{t("airplay.preparing")}</p>}
        {stage === "failed" && <>
          <p className="login-error" role="alert">{t("airplay.failed")}</p>
          <button type="button" className="safari-tv-pick" onClick={() => { again.current = 0; void prepare({ ...now.current.wish, at: now.current.place, ordinary: false }); }}>{t("common.retry")}</button>
        </>}
        {stage === "choosing" && <>
          <button type="button" className="primary safari-tv-pick" onClick={pick}><Airplay/> {t("airplay.choose")}</button>
          <p className="identify-hint" role="status">{t(waits ? "airplay.connectingHint" : "airplay.browserHint")}</p>
        </>}
        {stage === "returning" && <>
          <p className="safari-tv-says" role="status">{t(sure ? "airplay.soundStays" : "airplay.soundElsewhere")}</p>
          <button type="button" className="primary safari-tv-pick" onClick={() => { step("list"); videoRef.current?.webkitShowPlaybackTargetPicker?.(); }}><Airplay/> {t("airplay.bringBack")}</button>
        </>}
        {stage === "playing" && <>
          <p className="safari-tv-says" role="status">{t("airplay.onTv")}</p>
          <div className="safari-tv-time">
            <input ref={slider} type="range" aria-label={t("player.position")} min={0} max={Math.max(1, Math.round(film.duration))} step={1} value={Math.round(shown)}
              aria-valuetext={`${clock(shown)} / ${clock(film.duration)}`}
              onChange={(event) => setDragged(Number(event.target.value))}/>
            <div><span>{clock(shown)}</span><span>{clock(film.duration)}</span></div>
          </div>
          <div className="safari-tv-keys">
            <button type="button" className="icon-button" aria-label={t("live.back")} title={t("live.back")} onClick={() => seek(now.current.place - 10)}><RotateCcw/></button>
            <button type="button" className="primary" aria-label={t(meant ? "player.pause" : "player.play")} title={t(meant ? "player.pause" : "player.play")} onClick={toggle}>{meant ? <Pause/> : <Play/>}</button>
            <button type="button" className="icon-button" aria-label={t("live.forward")} title={t("live.forward")} onClick={() => seek(now.current.place + 10)}><RotateCw/></button>
            <button type="button" className="icon-button" aria-label={t("airplay.choose")} title={t("airplay.choose")} onClick={pick}><Airplay/></button>
          </div>
        </>}
        {(stage === "playing" || stage === "choosing") && <div className="safari-tv-choices">
          {sounds.length > 1 && <label>{t("player.sound")}<select value={wish.sound} onChange={(event) => chooseSound(Number(event.target.value))}>
            {sounds.map((track, index) => <option key={index} value={index}>{soundLabel(track)}</option>)}
          </select></label>}
          {texts.length > 0 && <label>{t("player.subtitles")}<select value={wish.wanted ?? ""} onChange={(event) => chooseText(event.target.value || null)}>
            <option value="">{t("player.subtitlesOff")}</option>
            {texts.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          </select></label>}
        </div>}
        {(stage === "playing" || stage === "choosing") && lacking && <p className="identify-hint">{t("airplay.noSubtitles")}</p>}
        {(stage === "playing" || stage === "choosing") && !lacking && wish.ordinary && wish.wanted !== null && session?.ordinaryPicture && <p className="identify-hint">{t("airplay.ordinaryHere")}</p>}
      </div>
      <footer className="dialog-foot"><button type="button" onClick={() => finish()}>{t("airplay.continueHere")}</button></footer>
    </div>
  </div>, document.body);
}

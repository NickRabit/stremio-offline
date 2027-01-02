import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Airplay, Pause, Play, RotateCcw, RotateCw, X } from "lucide-react";
import type { AirPlayFilm, AirPlayReturn } from "./airplay";
import { api } from "./api";
import { report } from "./diagnostics";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t } from "./i18n";
import { Standing, withoutTexts, type AirPlayVideo, type TelevisionSession } from "./safari-airplay";
import type { Track } from "./types";

/** A television without HDR says nothing when it refuses an HDR film with subtitles. It only never starts. */
const REFUSED_AFTER_S = 8;
/** How long the list of televisions may stay open before the film behind it is stopped. */
const CHOOSING_S = 90;
/** The browser does not name the television, so this is known until the page is left. */
let withoutHdr = false;
export const forgetTelevision = () => { withoutHdr = false; };

const clock = (seconds: number) => {
  const all = Math.max(0, Math.floor(seconds)), part = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(all / 3600);
  return `${hours ? `${hours}:${part(Math.floor(all / 60) % 60)}` : Math.floor(all / 60)}:${part(all % 60)}`;
};

interface Wish { at: number; sound: number; wanted: string | null; ordinary: boolean; bare?: boolean }

export function SafariTelevision({ film, sounds, soundLabel, onPlace, onDone }: {
  film: AirPlayFilm; sounds: Track[]; soundLabel: (track: Track) => string;
  /** The place in the film and whether it stands, for the player that saves it. */
  onPlace: (place: number, paused: boolean) => void;
  onDone: (answer: AirPlayReturn) => void;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  const videoRef = useRef<AirPlayVideo>(null);
  const [stage, setStage] = useState<"preparing" | "choosing" | "playing" | "failed">("preparing");
  const [session, setSession] = useState<TelevisionSession | null>(null);
  const [wish, setWish] = useState<Wish>({ at: film.position, sound: film.sound, wanted: film.texts?.wanted ?? null, ordinary: false });
  const [meant, setMeant] = useState(true);
  const [place, setPlace] = useState(film.position);
  const [dragged, setDragged] = useState<number | null>(null);
  const [lacking, setLacking] = useState(false);

  const now = useRef({ stage, session, wish, meant, place });
  now.current = { stage, session, wish, meant, place };
  const turn = useRef(0);
  const done = useRef(false);
  const ready = useRef(false);
  const again = useRef(0);
  const choosingSince = useRef<number | null>(null);
  const standing = useRef(new Standing());
  const began = useRef(Date.now());
  const steps = useRef<string[]>([]);
  const step = (what: string) => { if (steps.current.length < 60) steps.current.push(`${((Date.now() - began.current) / 1000).toFixed(1)} ${what}`); };
  const tell = () => { if (steps.current.length) report("INFO", "AirPlay from the browser", { steps: steps.current.join(", ") }); };

  const wireless = () => videoRef.current?.webkitCurrentPlaybackTargetIsWireless === true;
  const offset = () => { const held = now.current.session; return held && !held.whole && held.mode !== "direct" ? held.streamStart ?? held.offset : 0; };
  const settle = (at: number) => { now.current.place = at; setPlace(at); };
  const pass = (next: typeof stage) => { now.current.stage = next; setStage(next); };

  const release = () => {
    const id = now.current.session?.id;
    now.current.session = null;
    if (id) void api.stopPlayback(id).catch(() => undefined);
  };

  const prepare = async (next: Wish) => {
    const mine = ++turn.current;
    ready.current = false;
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
      video.src = bare ? withoutTexts(made.url) : made.url;
      video.load();
    } catch (failure) {
      if (mine !== turn.current || done.current) return;
      step("not prepared");
      if (next.ordinary) { void prepare({ ...next, ordinary: false, bare: true }); return; }
      report("WARN", "AirPlay from the browser could not start", { reason: failure instanceof Error ? failure.message : String(failure) });
      pass("failed");
    }
  };

  /** An HDR film together with subtitles is refused by every screen without HDR, this one included. */
  const ordinaryFor = (wanted: string | null) => wanted !== null && (withoutHdr || !window.matchMedia?.("(dynamic-range: high)").matches);

  const showText = () => {
    const video = videoRef.current, held = now.current.session;
    if (!video || !held) return;
    const index = held.texts?.findIndex(({ id }) => id === now.current.wish.wanted) ?? -1;
    for (let n = 0; n < video.textTracks.length; n += 1) video.textTracks[n]!.mode = n === index ? "showing" : "disabled";
  };

  const play = () => { void videoRef.current?.play().catch(() => step("play refused")); };

  const loaded = () => {
    const video = videoRef.current, held = now.current.session;
    if (!video || !held) return;
    ready.current = true;
    step("open");
    const at = now.current.place - offset();
    if (at > 0.5) video.currentTime = at;
    if (held.mode === "direct" && video.audioTracks && video.audioTracks.length > 1) {
      for (let n = 0; n < video.audioTracks.length; n += 1) video.audioTracks[n]!.enabled = n === now.current.wish.sound;
    }
    showText();
    if (now.current.stage === "playing" || wireless()) taken();
    else pass("choosing");
  };

  /** The television has the film. */
  const taken = () => {
    const video = videoRef.current;
    if (!video || !ready.current) return;
    if (now.current.stage !== "playing") step("television");
    choosingSince.current = null;
    pass("playing");
    video.muted = false;
    if (Math.abs(video.currentTime + offset() - now.current.place) > 1.5) video.currentTime = now.current.place - offset();
    standing.current.forget();
    if (now.current.meant) play();
  };

  const wirelessChanged = () => {
    if (done.current) return;
    if (wireless()) { taken(); return; }
    if (now.current.stage !== "playing" || !ready.current) return;
    step("television gone");
    videoRef.current?.pause();
    onPlace(now.current.place, true);
    pass("choosing");
  };

  const refused = (why: string) => {
    const { wish: asked, session: held } = now.current;
    const at = now.current.place;
    step(why);
    const hdr = Boolean(held?.playing?.hdr);
    if (hdr && !asked.ordinary && !asked.bare && asked.wanted !== null) {
      withoutHdr = true;
      void prepare({ ...asked, at, ordinary: held?.ordinaryPicture === true, bare: held?.ordinaryPicture !== true });
    } else if (hdr && !asked.ordinary && held?.ordinaryPicture) void prepare({ ...asked, at, ordinary: true });
    else if (again.current < 1) { again.current += 1; void prepare({ ...asked, at }); }
    else { tell(); pass("failed"); }
  };

  const pick = () => {
    const video = videoRef.current;
    if (!video?.webkitShowPlaybackTargetPicker) return;
    step("list");
    video.webkitShowPlaybackTargetPicker();
    if (now.current.stage === "playing" || wireless()) return;
    // WebKit hands over only a film that plays. Nothing of it is heard here.
    choosingSince.current = Date.now();
    video.muted = true;
    play();
  };

  const seek = (at: number) => {
    const held = now.current.session, video = videoRef.current;
    const end = Math.max(0, film.duration - 1), to = Math.min(Math.max(0, at), end);
    settle(to);
    if (!held || !video) return;
    standing.current.forget();
    step(`move ${Math.round(to)}`);
    if (held.mode !== "direct" && !held.whole) void prepare({ ...now.current.wish, at: to });
    else if (ready.current) video.currentTime = to;
    onPlace(to, !now.current.meant);
  };

  const toggle = () => {
    const next = !now.current.meant;
    now.current.meant = next;
    setMeant(next);
    standing.current.forget();
    if (next) play(); else videoRef.current?.pause();
    onPlace(now.current.place, !next);
  };

  const chooseSound = (sound: number) => {
    again.current = 0;
    void prepare({ ...now.current.wish, at: now.current.place, sound });
  };

  const chooseText = (wanted: string | null) => {
    const { session: held, wish: asked } = now.current;
    again.current = 0;
    const inside = held?.texts?.some(({ id }) => id === wanted) ?? false;
    const hdr = Boolean(held?.playing?.hdr) || asked.ordinary;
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
    done.current = true;
    turn.current += 1;
    step(ended ? "end" : "back");
    tell();
    const video = videoRef.current;
    const onTelevision = now.current.stage === "playing";
    video?.pause();
    if (video) { video.removeAttribute("src"); video.load(); }
    release();
    onDone({ position: now.current.place, playing: onTelevision ? now.current.meant : film.playing, sound: now.current.wish.sound, ended, subtitle: now.current.wish.wanted });
  };

  useDialogFocus(overlay, () => finish());
  useDialogViewport(overlay);

  useEffect(() => {
    done.current = false;
    const wanted = film.texts?.wanted ?? null;
    void prepare({ at: film.position, sound: film.sound, wanted, ordinary: ordinaryFor(wanted) });
    const video = videoRef.current;
    video?.addEventListener("webkitcurrentplaybacktargetiswirelesschanged", wirelessChanged);
    const leaving = () => { const id = now.current.session?.id; if (id) api.stopPlaybackOnUnload(id); };
    window.addEventListener("pagehide", leaving);
    const ping = setInterval(() => {
      const id = now.current.session?.id;
      if (id) void api.pingPlayback(id, { paused: !now.current.meant }).catch(() => undefined);
    }, 30_000);
    const look = setInterval(() => {
      const { stage: at, session: held, meant: plays } = now.current, element = videoRef.current;
      if (!element || !held || !ready.current) return;
      if (choosingSince.current !== null && at === "choosing" && Date.now() - choosingSince.current > CHOOSING_S * 1000) {
        choosingSince.current = null;
        element.pause();
      }
      if (at !== "playing" || !plays || element.seeking) { standing.current.forget(); return; }
      const stood = standing.current.seconds(element.currentTime, Date.now());
      const fussy = Boolean(held.playing?.hdr) && !now.current.wish.ordinary;
      if (stood >= (fussy ? REFUSED_AFTER_S : REFUSED_AFTER_S * 3)) refused("stands");
    }, 1000);
    return () => {
      clearInterval(ping); clearInterval(look);
      window.removeEventListener("pagehide", leaving);
      video?.removeEventListener("webkitcurrentplaybacktargetiswirelesschanged", wirelessChanged);
      turn.current += 1;
      release();
    };
  }, []);

  const shown = dragged ?? place;
  const texts = film.texts?.list ?? [];
  const move = (to: number) => { setDragged(null); seek(to); };
  return createPortal(<div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("live.playOnTv")}>
    <div className="panel identify-card dialog-split safari-tv-card">
      <div className="identify-head">
        <h2>{film.title || t("live.playOnTv")}</h2>
        <button type="button" className="icon-button" aria-label={t("airplay.continueHere")} title={t("airplay.continueHere")} onClick={() => finish()}><X/></button>
      </div>
      <div className="dialog-body safari-tv">
        <video ref={videoRef} className="safari-tv-film" playsInline preload="auto" x-webkit-airplay="allow" aria-hidden="true" tabIndex={-1}
          onLoadedMetadata={loaded}
          onTimeUpdate={(event) => {
            if (now.current.stage !== "playing" || !ready.current || event.currentTarget.seeking) return;
            settle(event.currentTarget.currentTime + offset());
            onPlace(now.current.place, event.currentTarget.paused);
          }}
          onEnded={() => {
            if (now.current.stage !== "playing") return;
            // A conversion that broke off looks like the end.
            if (film.duration - now.current.place > 30) refused("short end"); else finish(true);
          }}
          onError={() => { if (videoRef.current?.getAttribute("src")) refused("error"); }}/>
        {stage === "preparing" && <p className="identify-hint" role="status">{t("airplay.preparing")}</p>}
        {stage === "failed" && <>
          <p className="login-error" role="alert">{t("airplay.failed")}</p>
          <button type="button" className="safari-tv-pick" onClick={() => { again.current = 0; void prepare({ ...now.current.wish, at: now.current.place, ordinary: false }); }}>{t("common.retry")}</button>
        </>}
        {stage === "choosing" && <>
          <button type="button" className="primary safari-tv-pick" onClick={pick}><Airplay/> {t("airplay.choose")}</button>
          <p className="identify-hint">{t("airplay.browserHint")}</p>
        </>}
        {stage === "playing" && <>
          <p className="safari-tv-says" role="status">{t("airplay.onTv")}</p>
          <div className="safari-tv-time">
            <input type="range" aria-label={t("player.position")} min={0} max={Math.max(1, Math.round(film.duration))} step={1} value={Math.round(shown)}
              aria-valuetext={`${clock(shown)} / ${clock(film.duration)}`}
              onChange={(event) => setDragged(Number(event.target.value))}
              onPointerUp={(event) => { if (dragged !== null) move(Number(event.currentTarget.value)); }}
              onKeyUp={(event) => { if (dragged !== null) move(Number(event.currentTarget.value)); }}
              onBlur={(event) => { if (dragged !== null) move(Number(event.currentTarget.value)); }}/>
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
        {(stage === "playing" || stage === "choosing") && !lacking && wish.ordinary && session?.ordinaryPicture && <p className="identify-hint">{t("airplay.ordinaryHere")}</p>}
      </div>
      <footer className="dialog-foot"><button type="button" onClick={() => finish()}>{t("airplay.continueHere")}</button></footer>
    </div>
  </div>, document.body);
}

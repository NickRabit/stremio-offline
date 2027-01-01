import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Airplay, Check, ChevronRight, Pause, Play, RotateCcw, RotateCw, SkipForward, Square, Tv, X } from "lucide-react";
import { api, ApiError, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { TimelineBar } from "./TimelineBar";
import { t, useI18n } from "./i18n";
import { commandId, followTelevision, livePosition, type TvRequest } from "./live-tv";
import type { LiveAction, LiveTarget, LiveTelevision, LiveTitle } from "./types";

interface LiveTvValue {
  /** The account is open on a television, so sending there makes sense. */
  available: boolean;
  /** Asks which television and sends the title there. True once a television took it. */
  play(request: TvRequest, other?: () => void): Promise<boolean>;
  want(): void;
}

const LiveTvContext = createContext<LiveTvValue>({ available: false, play: async () => false, want: () => undefined });

export function useLiveTv(): LiveTvValue {
  const value = useContext(LiveTvContext);
  const { want } = value;
  useEffect(want, [want]);
  return value;
}

const FRESH_MS = 5 * 60_000;
const PROBE_RETRIES_MS = [5_000, 15_000, 60_000];
const LOST_MS = 2 * 60_000;
const PICK_MS = 2_500;
const NOTICE_MS = 5_000;
const KEPT = "live-remote";

interface Followed { account: string; id: string; name: string }
const keptRemote = (account: string): Followed | null => {
  try {
    const kept = JSON.parse(localStorage.getItem(KEPT) ?? "null") as Followed | null;
    return kept && kept.account === account && kept.id && kept.name ? kept : null;
  } catch { return null; }
};
const keepRemote = (followed: Followed | null) => {
  try {
    if (followed) localStorage.setItem(KEPT, JSON.stringify(followed)); else localStorage.removeItem(KEPT);
  } catch { /* storage may be unavailable */ }
};

export function LiveTvProvider({ account, enabled, children }: { account: string; enabled: boolean; children: ReactNode }) {
  const [televisions, setTelevisions] = useState<LiveTelevision[]>([]);
  const readAt = useRef(-Infinity);
  const [asked, setAsked] = useState<{ request: TvRequest; done: (taken: boolean) => void; other?: () => void } | null>(null);
  const [followed, setFollowed] = useState<Followed | null>(null);
  const [remoteOpen, setRemoteOpen] = useState(false);

  const retry = useRef<number | undefined>(undefined);
  const current = useRef<string | null>(null);
  useEffect(() => {
    current.current = account;
    return () => { current.current = null; window.clearTimeout(retry.current); };
  }, [account, enabled]);
  useEffect(() => {
    readAt.current = -Infinity;
    setTelevisions([]);
    setRemoteOpen(false);
    setFollowed(enabled ? keptRemote(account) : null);
    setAsked((current) => { current?.done(false); return null; });
  }, [account, enabled]);

  const want = useCallback(() => {
    if (!enabled || Date.now() - readAt.current < FRESH_MS) return;
    readAt.current = Date.now();
    let tries = 0;
    const read = () => void api.liveTelevisions().then(({ targets }) => { if (account === current.current) setTelevisions(targets ?? []); }, () => {
      if (account !== current.current) return;
      // Nothing asks again by itself on a page that is already open, and Play on TV would stay away.
      retry.current = window.setTimeout(read, PROBE_RETRIES_MS[Math.min(tries++, PROBE_RETRIES_MS.length - 1)]);
    });
    read();
  }, [account, enabled]);
  const play = useCallback((request: TvRequest, other?: () => void) => new Promise<boolean>((done) => setAsked({ request, done, other })), []);
  const available = enabled && televisions.length > 0;
  const value = useMemo(() => ({ available, play, want }), [available, play, want]);

  const follow = useCallback((television: LiveTelevision, open: boolean) => {
    const next = { account, id: television.id, name: television.name };
    keepRemote(next);
    setFollowed(next);
    setRemoteOpen(open);
  }, [account]);
  const forget = useCallback(() => { keepRemote(null); setFollowed(null); setRemoteOpen(false); }, []);
  const finish = (taken: boolean) => { asked?.done(taken); setAsked(null); };
  const chooseOther = () => {
    const other = asked?.other;
    finish(false);
    if (other) void Promise.resolve().then(other);
  };

  return <LiveTvContext.Provider value={value}>
    {children}
    {asked && <TvPicker request={asked.request} onClose={() => finish(false)}
      onOther={asked.other ? chooseOther : undefined}
      onSent={(television) => { finish(true); follow(television, true); }}
      onRemote={(television) => { finish(false); follow(television, true); }}/>}
    {followed && <FollowedTelevision key={followed.id} television={followed} open={remoteOpen} onOpen={setRemoteOpen} onGone={forget}/>}
  </LiveTvContext.Provider>;
}

/** Which television, and whether it may give up what it plays. */
function TvPicker({ request, onClose, onOther, onSent, onRemote }: {
  request: TvRequest;
  onClose: () => void;
  onOther?: () => void;
  onSent: (television: LiveTelevision) => void;
  onRemote: (television: LiveTelevision) => void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement | null>(null);
  const [televisions, setTelevisions] = useState<LiveTelevision[] | null>(null);
  const [replacing, setReplacing] = useState<LiveTelevision | null>(null);
  const [sending, setSending] = useState<LiveTelevision | null>(null);
  const [error, setError] = useState("");
  const [reads, setReads] = useState(0);
  const alive = useRef(true);
  const released = useRef(false);
  const close = () => { if (!sending) onClose(); };
  useDialogFocus(overlay, close);
  useDialogViewport(overlay);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // Every button is disabled meanwhile, and keys pressed with no focus here would reach the player.
  useEffect(() => { if (sending) overlay.current?.focus(); }, [sending]);
  useEffect(() => {
    const controller = new AbortController();
    setTelevisions(null);
    void api.liveTelevisions(controller.signal).then(
      ({ targets }) => { if (!controller.signal.aborted) setTelevisions(targets); },
      (failure) => { if (!controller.signal.aborted) { setTelevisions([]); setError(describeError(failure)); } },
    );
    return () => controller.abort();
  }, [reads]);

  const send = async (television: LiveTelevision, replace: boolean) => {
    if (sending) return;
    setSending(television);
    setReplacing(null);
    setError("");
    try {
      if (!released.current) {
        await request.release?.();
        released.current = true;
      }
      const { release: _release, ...body } = request;
      const { result } = await api.playOnTelevision(television.id, { ...body, commandId: commandId(), ...(replace ? { replace: true as const } : {}) });
      if (!alive.current) return;
      if (result === "accepted") { onSent(television); return; }
      if (result === "busy") setReplacing(television);
      else setError(t(result === "refused" ? "live.refused" : "live.unreachable", { tv: television.name }));
    } catch (failure) {
      const denied = failure instanceof ApiError && failure.code === "RESOURCE_NOT_FOUND";
      if (alive.current) setError(denied ? t("live.refused", { tv: television.name }) : describeError(failure));
    }
    if (alive.current) setSending(null);
  };

  return createPortal(<div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("live.playOnTv")}
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="panel identify-card dialog-split live-tv-card">
      <div className="identify-head">
        <h2>{t("live.playOnTv")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={sending !== null} onClick={close}><X/></button>
      </div>
      <div className="dialog-body">
        {replacing
          ? <p className="live-tv-question">{replacing.playing
            ? t("live.replaceTitle", { title: replacing.playing, tv: replacing.name })
            : t("live.replaceAny", { tv: replacing.name })}</p>
          : <>
            {televisions === null && <p className="identify-hint" role="status">{t("live.looking")}</p>}
            {televisions?.length === 0 && !error && <p className="identify-hint">{t("live.none")}</p>}
            {televisions && televisions.length > 0 && <ul className="live-tv-list">
              {televisions.map((television) => <li key={television.id}>
                <button type="button" className="live-tv-row" disabled={!television.reachable || sending !== null}
                  onClick={() => television.playing ? setReplacing(television) : void send(television, false)}>
                  <Tv/>
                  <span><strong>{television.name}</strong><small>{sending?.id === television.id ? t("live.sending")
                    : !television.reachable ? t("live.notAnswering")
                      : television.playing ? t("live.nowPlaying", { title: television.playing }) : t("live.ready")}</small></span>
                  {television.reachable && <ChevronRight/>}
                </button>
                {television.reachable && television.playing && <button type="button" className="live-tv-control" disabled={sending !== null}
                  onClick={() => onRemote(television)}>{t("live.remote")}</button>}
              </li>)}
            </ul>}
          </>}
        {onOther && <div className="live-tv-list"><button type="button" className="live-tv-row" disabled={sending !== null} onClick={onOther}>
          <Airplay/><span><strong>{t("airplay.other")}</strong><small>{t("airplay.otherHint")}</small></span>
        </button></div>}
        {!replacing && <>
          {televisions?.some((television) => !television.reachable) && <p className="identify-hint">{t("live.notAnsweringHelp", { setting: t("tv.playFromPhone") })}</p>}
          {televisions !== null && <p className="identify-hint">{t("live.sameAccount")}</p>}
        </>}
      </div>
      <footer className="dialog-foot">
        {error && <p className="login-error" role="alert">{error}</p>}
        {replacing ? <>
          <button type="button" onClick={() => setReplacing(null)}>{t("common.cancel")}</button>
          <button type="button" className="primary" onClick={() => void send(replacing, true)}>{t("live.replace")}</button>
        </> : <>
          <button type="button" disabled={televisions === null || sending !== null} onClick={() => { setError(""); setReads((value) => value + 1); }}>{t("live.lookAgain")}</button>
          <button type="button" disabled={sending !== null} onClick={close}>{t("common.cancel")}</button>
        </>}
      </footer>
    </div>
  </div>, document.body);
}

const clock = (value: number) => {
  const total = Math.max(0, Math.floor(value));
  const hours = Math.floor(total / 3600);
  return `${hours ? `${hours}:` : ""}${String(Math.floor((total % 3600) / 60)).padStart(hours ? 2 : 1, "0")}:${String(total % 60).padStart(2, "0")}`;
};

/** The television this device sent something to or took the remote of, until its play ends. */
function FollowedTelevision({ television, open, onOpen, onGone }: {
  television: Followed;
  open: boolean;
  onOpen: (open: boolean) => void;
  onGone: () => void;
}) {
  useI18n();
  const [target, setTarget] = useState<LiveTarget | null>(null);
  const [notice, setNotice] = useState("");
  const arrivedAt = useRef(0);
  const goneRef = useRef(onGone);
  goneRef.current = onGone;
  useEffect(() => followTelevision(television.id, (next) => {
    if (!next || (next.reachable && (!next.state || next.state.phase === "ended"))) { goneRef.current(); return; }
    arrivedAt.current = performance.now();
    // What played stays on screen while the connection is being found again.
    setTarget((current) => next.reachable ? next : { ...next, state: current?.state ?? null });
  }), [television.id]);
  const lost = target !== null && !target.reachable;
  useEffect(() => {
    if (!lost) return;
    const timer = setTimeout(() => goneRef.current(), LOST_MS);
    return () => clearTimeout(timer);
  }, [lost]);

  const send = useCallback(async (action: LiveAction) => {
    const playId = target?.state?.playId;
    if (!playId) return false;
    setNotice("");
    const { result } = await api.controlTelevision(television.id, { commandId: commandId(), playId, ...action })
      .catch(() => ({ result: "unreachable" as const }));
    if (result !== "accepted") setNotice(t(result === "unreachable" ? "live.commandLost" : "live.commandRefused"));
    return result === "accepted";
  }, [television.id, target?.state?.playId]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  const position = () => target?.reachable ? livePosition(target, performance.now() - arrivedAt.current) : target?.state?.position ?? 0;
  const state = target?.state;
  const status = notice ? notice : lost ? t("live.lost")
    : !state ? t("live.sending")
      : state.moving ? t("live.movingTo", { time: clock(state.position) })
      : state.phase === "playing" ? t("live.playingOn", { tv: television.name })
        : t(`live.phase.${state.phase as Exclude<typeof state.phase, "playing" | "ended">}`);
  const toggles = state?.phase === "playing" || state?.phase === "paused" || state?.phase === "buffering";
  const paused = state?.phase === "paused";
  const toggle = <button type="button" className="play-toggle" disabled={lost || !toggles} aria-label={paused ? t("player.play") : t("player.pause")}
    onClick={() => void send({ action: paused ? "resume" : "pause" })}>{paused ? <Play/> : <Pause/>}</button>;

  if (!open) return createPortal(<div className="live-tv-bar" role="region" aria-label={t("live.remote")}>
    <button type="button" className="live-tv-bar-open" onClick={() => onOpen(true)}>
      <Tv/><span><strong>{state?.title || television.name}</strong><small>{status}</small></span>
    </button>
    {toggle}
  </div>, document.body);
  return <TvRemote television={television} target={target} status={status} toggle={toggle} position={position} onSend={send} onClose={() => onOpen(false)}/>;
}

function TvRemote({ television, target, status, toggle, position, onSend, onClose }: {
  television: Followed;
  target: LiveTarget | null;
  status: string;
  toggle: ReactNode;
  position: () => number;
  onSend: (action: LiveAction) => Promise<boolean>;
  onClose: () => void;
}) {
  const overlay = useRef<HTMLDivElement | null>(null);
  const leave = () => { if (choosing) setChoosing(false); else onClose(); };
  useDialogFocus(overlay, leave);
  useDialogViewport(overlay);
  const [, tick] = useState(0);
  /** Where the finger holds the timeline, or where the television was just told to go. */
  const [aim, setAim] = useState<number | null>(null);
  const [choosing, setChoosing] = useState(false);
  /** Chosen here and not on the television yet: a new track or source takes it a while. */
  const [picked, setPicked] = useState<{ audio?: string; subtitle?: string; source?: string }>({});
  const state = target?.state ?? null;
  // Nothing here can help: the television needs its own viewer, or another title.
  const guided = Boolean(target?.reachable && state && ["choosing", "failed"].includes(state.phase));
  const live = Boolean(target?.reachable && state && ["playing", "paused", "buffering"].includes(state.phase));
  useEffect(() => {
    if (state?.phase !== "playing") return;
    const timer = setInterval(() => tick((value) => value + 1), 500);
    return () => clearInterval(timer);
  }, [state?.phase]);
  const playId = state?.playId;
  const playNow = useRef(playId);
  playNow.current = playId;
  // What was chosen or aimed at belongs to the play it was chosen for.
  useEffect(() => { setAim(null); setPicked({}); setChoosing(false); }, [playId]);
  const chosen = { audio: state?.audioTrack ?? "", subtitle: state?.subtitleTrack ?? "", source: state?.source ?? "" };
  const settled = state?.phase !== "buffering";
  useEffect(() => {
    if (!Object.keys(picked).length) return;
    if (Object.entries(picked).every(([kind, id]) => chosen[kind as keyof typeof chosen] === id)) { setPicked({}); return; }
    if (!settled) return;
    // The television went on without it, and has said why on its own screen.
    const timer = setTimeout(() => setPicked({}), PICK_MS);
    return () => clearTimeout(timer);
  }, [picked, settled, chosen.audio, chosen.subtitle, chosen.source]);
  const pick = (choice: typeof picked, action: LiveAction) => {
    setPicked((current) => ({ ...current, ...choice }));
    void onSend(action).then((taken) => { if (!taken && playNow.current === playId) setPicked({}); });
  };
  const sources = state?.sources ?? [];
  const source = sources.find((entry) => entry.id === (picked.source ?? chosen.source));
  const at = aim ?? position();
  const go = (to: number, action: LiveAction) => {
    setAim(to);
    void onSend(action).finally(() => { if (playNow.current === playId) setAim((current) => current === to ? null : current); });
  };
  const skip = (seconds: number) => {
    if (live) go(Math.min(state?.duration || Infinity, Math.max(0, at + seconds)), { action: "skip", seconds });
  };

  return createPortal(<div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("live.remote")}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="panel identify-card dialog-split live-tv-remote">
      <div className="identify-head">
        <h2>{choosing ? t("sources.heading") : television.name}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={leave}><X/></button>
      </div>
      <div className="dialog-body">
        {choosing ? <ul className="live-tv-list">
          {sources.map((entry) => <li key={entry.id}>
            <button type="button" className="live-tv-row" disabled={!live} aria-current={entry.id === source?.id ? "true" : undefined}
              onClick={() => { setChoosing(false); if (entry.id !== source?.id) pick({ source: entry.id }, { action: "source", source: entry.id }); }}>
              <span><strong>{entry.label}</strong>{entry.detail && <small>{entry.detail}</small>}</span>
              {entry.id === source?.id && <Check aria-label={t("tv.nowPlaying")}/>}
            </button>
          </li>)}
        </ul> : <>
        {state?.poster ? <img className="live-tv-poster" src={state.poster} alt=""/> : <div className="live-tv-poster" aria-hidden="true"><Tv/></div>}
        <strong className="live-tv-title">{state?.title}</strong>
        <p className={guided ? "live-tv-guide" : "identify-hint"} role="status">{status}</p>
        {!guided && <><div className="live-tv-timeline">
          <div onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            skip(event.key === "ArrowLeft" ? -10 : 10);
          }}>
            <TimelineBar key={playId} value={at} max={state?.duration ?? 0} disabled={!live || !state?.duration} onScrub={setAim}
              onSeek={(to) => go(to, { action: "seek", position: to })}/>
          </div>
          <span>{state?.duration ? clock(at) : ""}</span><span>{state?.duration ? clock(state.duration) : ""}</span>
        </div>
        <div className="live-tv-controls">
          <button type="button" disabled={!live} aria-label={t("live.back")} onClick={() => skip(-10)}><RotateCcw/> 10</button>
          {toggle}
          <button type="button" disabled={!live} aria-label={t("live.forward")} onClick={() => skip(10)}>10 <RotateCw/></button>
        </div></>}
        {!guided && <div className="live-tv-tracks">{state && state.audio.length > 1 && <label className="live-tv-track"><span>{t("player.audioTrack")}</span>
          <select value={picked.audio ?? chosen.audio} disabled={!live} onChange={(event) => pick({ audio: event.target.value }, { action: "audio", track: event.target.value })}>
            {state.audioTrack === undefined && <option value=""/>}
            {state.audio.map((track) => <option key={track.id} value={track.id}>{track.label}</option>)}
          </select></label>}
        {state && state.subtitles.length > 0 && <label className="live-tv-track"><span>{t("player.subtitles")}</span>
          <select value={picked.subtitle ?? chosen.subtitle} disabled={!live} onChange={(event) => pick({ subtitle: event.target.value }, { action: "subtitle", track: event.target.value || null })}>
            <option value="">{t("player.subtitlesOff")}</option>
            {state.subtitles.map((track) => <option key={track.id} value={track.id}>{track.label}</option>)}
          </select></label>}</div>}
        {!guided && sources.length > 1 && <button type="button" className="live-tv-row live-tv-source" disabled={!live} onClick={() => setChoosing(true)}>
          <span><small>{t("detail.tech.source")}</small><strong>{source?.label ?? t("sources.heading")}</strong>{source?.detail && <small>{source.detail}</small>}</span><ChevronRight/>
        </button>}</>}
      </div>
      <footer className="dialog-foot">
        {choosing ? <button type="button" onClick={() => setChoosing(false)}>{t("common.cancel")}</button> : <>
        {state?.next && <button type="button" disabled={!live} title={state.next} onClick={() => void onSend({ action: "next" })}><SkipForward/> {t("player.nextEpisode")}</button>}
        <button type="button" disabled={!target?.reachable || !state} onClick={() => void onSend({ action: "stop" })}><Square/> {t("live.stop")}</button></>}
      </footer>
    </div>
  </div>, document.body);
}

/** The menu entry a library file offers while the account has a television. */
export function PlayOnTvMenuItem({ title, onSelect }: { title: LiveTitle; onSelect: () => void }) {
  const tv = useLiveTv();
  if (!tv.available) return null;
  return <button type="button" onClick={() => { onSelect(); void tv.play({ title }); }}><Tv/> {t("live.playOnTv")}</button>;
}

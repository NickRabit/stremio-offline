import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hlsIfLoaded, loadHls } from "./hls-loader";
import { buildSoundGraph, soundEligible, soundSupported, streamChannels, type SoundPrefs } from "./player-sound";
import type { PlaybackSession } from "./types";

const RESUME_WAIT_MS = 1_000;
const sources = new WeakMap<HTMLVideoElement, MediaElementAudioSourceNode>();

/** Once an element has a source node it is heard only through Web Audio, for the rest of its
 *  life, even with both switches off again: every later stream must stay within the graph. */
export const elementCaptured = (video: HTMLVideoElement | null): boolean => Boolean(video && sources.has(video));

type AudioWindow = Window & {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
};

type SoundGraph = { dispose(): void };

export function usePlayerSound(
  video: HTMLVideoElement | null,
  session: PlaybackSession | null,
  prefs: SoundPrefs,
  /** While true an element not captured yet is left alone: the answer on its way may be unfit. */
  holdCapture = false,
): { supported: boolean; eligible: boolean; connected: boolean; waiting: boolean; activate(): void } {
  const hlsSupportKnownRef = useRef<boolean | null>(null);
  const [supported, setSupported] = useState(() => {
    const Hls = hlsIfLoaded();
    hlsSupportKnownRef.current = Boolean(Hls);
    return Hls ? soundSupported(Hls.isSupported()) : false;
  });
  const channels = useMemo(() => session ? streamChannels(session) : null, [session]);
  const eligible = Boolean(session && soundEligible(session));
  const switchedOn = prefs.dialogue || prefs.level;
  const [connected, setConnected] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [ctxState, setCtxState] = useState<AudioContextState | null>(null);
  const [sourceReady, setSourceReady] = useState(false);
  const [activated, setActivated] = useState(false);

  const videoRef = useRef(video);
  videoRef.current = video;
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const contextRef = useRef<AudioContext | null>(null);
  const graphRef = useRef<SoundGraph | null>(null);
  const contextCleanupRef = useRef<(() => void) | null>(null);
  const hasSourceRef = useRef(false);
  const resumeTokenRef = useRef(0);
  const resumePendingRef = useRef(false);
  const resumeSlowTimerRef = useRef<number | undefined>(undefined);
  const sawRunningRef = useRef(false);

  const clearResumeTimer = useCallback(() => {
    if (resumeSlowTimerRef.current !== undefined) window.clearTimeout(resumeSlowTimerRef.current);
    resumeSlowTimerRef.current = undefined;
  }, []);

  const needsSound = useCallback(() => {
    const current = prefsRef.current;
    return current.dialogue || current.level || hasSourceRef.current;
  }, []);

  const resumeRef = useRef<() => void>(() => undefined);
  const scheduleResumeNoticeRef = useRef<(token: number) => void>(() => undefined);

  const resume = useCallback(() => {
    const ctx = contextRef.current;
    if (!ctx || ctx.state === "closed") return;
    const token = ++resumeTokenRef.current;
    resumePendingRef.current = true;
    clearResumeTimer();
    setWaiting(false);
    let result: Promise<void>;
    try {
      result = ctx.resume();
    } catch {
      resumePendingRef.current = false;
      if (needsSound()) setWaiting(true);
      return;
    }
    scheduleResumeNoticeRef.current(token);
    void Promise.resolve(result).then(() => {
      if (token !== resumeTokenRef.current || ctx !== contextRef.current) return;
      resumePendingRef.current = false;
      clearResumeTimer();
      setCtxState(ctx.state);
      if (ctx.state === "running") {
        sawRunningRef.current = true;
        setWaiting(false);
      } else if (needsSound()) {
        setWaiting(true);
      }
    }, () => {
      if (token !== resumeTokenRef.current || ctx !== contextRef.current) return;
      resumePendingRef.current = false;
      clearResumeTimer();
      if (ctx.state !== "running" && needsSound()) setWaiting(true);
    });
  }, [clearResumeTimer, needsSound]);
  resumeRef.current = resume;

  scheduleResumeNoticeRef.current = (token) => {
    clearResumeTimer();
    const current = videoRef.current;
    if (!current || current.paused || current.ended) return;
    resumeSlowTimerRef.current = window.setTimeout(() => {
      const ctx = contextRef.current;
      if (token !== resumeTokenRef.current || !resumePendingRef.current || !ctx || ctx.state === "running") return;
      if (needsSound()) setWaiting(true);
    }, RESUME_WAIT_MS);
  };

  const teardown = useCallback((notify: boolean) => {
    clearResumeTimer();
    resumeTokenRef.current += 1;
    resumePendingRef.current = false;
    graphRef.current?.dispose();
    graphRef.current = null;
    contextCleanupRef.current?.();
    contextCleanupRef.current = null;
    const ctx = contextRef.current;
    contextRef.current = null;
    hasSourceRef.current = false;
    sawRunningRef.current = false;
    if (ctx && ctx.state !== "closed") {
      try { void Promise.resolve(ctx.close()).catch(() => undefined); } catch { /* already closed */ }
    }
    if (notify) {
      setConnected(false);
      setWaiting(false);
      setCtxState(null);
      setSourceReady(false);
      setActivated(false);
    }
  }, [clearResumeTimer]);

  const activate = useCallback(() => {
    const audioWindow = window as AudioWindow;
    const Constructor = audioWindow.AudioContext ?? audioWindow.webkitAudioContext;
    if (typeof Constructor !== "function") return;
    setActivated(true);
    let ctx = contextRef.current;
    if (!ctx || ctx.state === "closed") {
      contextCleanupRef.current?.();
      let created: AudioContext;
      // A browser can refuse one (too many open, say). Nothing is captured yet, so the element is
      // heard as it always was, and the next use asks again.
      try { created = new Constructor(); }
      catch {
        setActivated(false);
        return;
      }
      ctx = created;
      contextRef.current = created;
      sawRunningRef.current = created.state === "running";
      setCtxState(created.state);
      const onStateChange = () => {
        if (contextRef.current !== created) return;
        setCtxState(created.state);
        if (created.state === "running") {
          sawRunningRef.current = true;
          resumePendingRef.current = false;
          resumeTokenRef.current += 1;
          clearResumeTimer();
          setWaiting(false);
          return;
        }
        graphRef.current?.dispose();
        graphRef.current = null;
        setConnected(false);
        if (created.state !== "closed" && sawRunningRef.current && needsSound()) setWaiting(true);
      };
      created.addEventListener("statechange", onStateChange);
      contextCleanupRef.current = () => created.removeEventListener("statechange", onStateChange);
    }
    resumeRef.current();
  }, [clearResumeTimer, needsSound]);

  // Asked again with every new stream until it is known: the module load can fail once and
  // succeed when the player itself asks for it, and a stream is what the answer matters for.
  useEffect(() => {
    if (hlsSupportKnownRef.current) return;
    const Hls = hlsIfLoaded();
    if (Hls) {
      hlsSupportKnownRef.current = true;
      setSupported(soundSupported(Hls.isSupported()));
      return;
    }
    let live = true;
    void loadHls().then((loaded) => {
      if (!live) return;
      hlsSupportKnownRef.current = true;
      setSupported(soundSupported(loaded.isSupported()));
    }, () => {
      if (live) setSupported(false);
    });
    return () => { live = false; };
  }, [session]);

  useEffect(() => {
    const ctx = contextRef.current;
    const currentVideo = videoRef.current;
    // An element Web Audio has captured is heard only through it. A stream the graph cannot take
    // -- one answered before the server knew of the cap, or whose channels are unknown -- still
    // plays through the plain pass-through, never into silence, until a restart converts it.
    const captured = Boolean(currentVideo && sources.has(currentVideo));
    const unfit = !eligible || channels === null;
    if (!ctx || ctx.state !== "running" || !supported || !currentVideo || (unfit && !captured)
      || (!switchedOn && !hasSourceRef.current && !activated)) {
      graphRef.current?.dispose();
      graphRef.current = null;
      setConnected(false);
      return;
    }

    let source = sources.get(currentVideo);
    if (!source && holdCapture) {
      graphRef.current?.dispose();
      graphRef.current = null;
      setConnected(false);
      return;
    }
    if (!source) {
      source = ctx.createMediaElementSource(currentVideo);
      sources.set(currentVideo, source);
      hasSourceRef.current = true;
      setSourceReady(true);
    }
    graphRef.current?.dispose();
    graphRef.current = unfit
      ? buildSoundGraph(ctx, source, { dialogue: false, level: false }, channels ?? [6])
      : buildSoundGraph(ctx, source, prefsRef.current, channels);
    setConnected(!unfit);
    setWaiting(false);
  }, [activated, channels, ctxState, eligible, holdCapture, prefs.dialogue, prefs.level, switchedOn, supported, video]);

  useEffect(() => {
    const ctx = contextRef.current;
    // A captured element is heard only through the context, whatever its stream: should the
    // context stop, the notice that brings it back is shown even for a stream the switches
    // cannot process, which plays through the plain pass-through.
    const currentVideo = videoRef.current;
    const captured = Boolean(currentVideo && sources.has(currentVideo));
    if (!supported || (!eligible && !captured) || (!switchedOn && !sourceReady)) {
      setWaiting(false);
      return;
    }
    if (!ctx) {
      if (switchedOn) setWaiting(true);
      return;
    }
    if (ctx.state === "running" && connected) {
      setWaiting(false);
      return;
    }
    if (!resumePendingRef.current && ctx.state !== "running" && needsSound()) setWaiting(true);
  }, [connected, ctxState, eligible, needsSound, sourceReady, supported, switchedOn]);

  useEffect(() => {
    const onPlay = () => {
      const ctx = contextRef.current;
      if (ctx && ctx.state !== "running" && needsSound()) resumeRef.current();
    };
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      const ctx = contextRef.current;
      if (ctx && ctx.state !== "running" && needsSound()) resumeRef.current();
    };
    const currentVideo = video;
    currentVideo?.addEventListener("play", onPlay);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      currentVideo?.removeEventListener("play", onPlay);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [needsSound, video]);

  useEffect(() => {
    if (!video) return;
    return () => teardown(true);
  }, [teardown, video]);

  useEffect(() => () => teardown(false), [teardown]);

  return { supported, eligible, connected, waiting, activate };
}

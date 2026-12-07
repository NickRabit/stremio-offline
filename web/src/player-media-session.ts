export type MediaAction = "play" | "pause" | "seekbackward" | "seekforward" | "seekto" | "previoustrack" | "nexttrack";

export interface MediaSessionHandlers {
  play: () => void;
  pause: () => void;
  seekBy: (deltaSeconds: number) => void;
  seekTo: (seconds: number) => void;
  previous?: () => void;
  next?: () => void;
}

export function mediaSession(): MediaSession | null {
  if (typeof navigator === "undefined" || typeof window === "undefined") return null;
  if (typeof window.MediaMetadata !== "function") return null;
  return navigator.mediaSession ?? null;
}

export function mediaArtwork(poster: string | undefined, base: string): MediaImage[] {
  return poster ? [{ src: new URL(poster, base).href }] : [];
}

export function bindMediaSession(session: MediaSession, handlers: MediaSessionHandlers): () => void {
  const registered: MediaAction[] = [];
  const set = (action: MediaAction, handler: MediaSessionActionHandler | null) => {
    try {
      session.setActionHandler(action, handler);
      return true;
    } catch {
      return false;
    }
  };
  const bind = (action: MediaAction, handler: MediaSessionActionHandler) => {
    if (set(action, handler)) registered.push(action);
  };

  bind("play", handlers.play);
  bind("pause", handlers.pause);
  bind("seekbackward", (details) => handlers.seekBy(-(details.seekOffset ?? 10)));
  bind("seekforward", (details) => handlers.seekBy(details.seekOffset ?? 10));
  bind("seekto", (details) => {
    if (Number.isFinite(details.seekTime)) handlers.seekTo(details.seekTime!);
  });
  if (handlers.previous) bind("previoustrack", handlers.previous);
  if (handlers.next) bind("nexttrack", handlers.next);

  return () => {
    for (const action of registered) set(action, null);
  };
}

export function mediaPositionState(time: number, duration: number, rate: number): MediaPositionState | null {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const position = Number.isFinite(time) ? Math.min(duration, Math.max(0, time)) : 0;
  return {
    duration,
    position,
    ...(Number.isFinite(rate) && rate > 0 ? { playbackRate: rate } : {}),
  };
}

export function setMediaMetadata(session: MediaSession, title: string, poster: string | undefined, base: string): void {
  session.metadata = new MediaMetadata({
    title,
    artist: "Stremio Offline",
    artwork: mediaArtwork(poster, base),
  });
}

export function clearMediaSession(session: MediaSession): void {
  session.metadata = null;
  session.playbackState = "none";
}

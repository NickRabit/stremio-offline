import { useEffect, useRef, type RefObject } from "react";
import { AssCanvas } from "./ass-canvas";
import { needsSystemFonts } from "./ass-script";

const RETRY_MS = 2_000;

interface Props {
  video: RefObject<HTMLVideoElement | null>;
  /** The original track, once there is something to read. */
  url: string | undefined;
  /** Changes when the same track has more to offer. */
  revision: string;
  fonts: string[];
  /** Where the stream's own zero lies in the film. */
  start: number;
  delay: number;
  sync: number;
  stretch: number;
  hidden: boolean;
  /** Changes when the picture is laid out differently. */
  layout: string;
  onDrawn: (drawn: boolean) => void;
  /** The plain text stays for the rest of this track. */
  onGivenUp: (reason: string) => void;
}

const loadFont = async (url: string, signal: AbortSignal): Promise<Uint8Array | undefined> => {
  const response = await fetch(url, { signal }).catch(() => undefined);
  const bytes = response?.ok ? await response.arrayBuffer().catch(() => undefined) : undefined;
  return bytes && new Uint8Array(bytes);
};

/** One ASS track as its author styled it. Mounted per track; a new read only replaces its text. */
export function StyledSubtitles(props: Props) {
  const { video, url, revision, start, delay, sync, stretch, hidden, layout } = props;
  const host = useRef<HTMLDivElement>(null);
  const engine = useRef<AssCanvas | undefined>(undefined);
  const current = useRef(props);
  current.current = props;
  /** The latest text, or nothing while a newer one cannot be had. */
  const track = useRef<string | undefined>(undefined);
  const opening = useRef(false);
  const ownFonts = useRef(false);
  const givenUp = useRef(false);
  const mounted = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    mounted.current = controller;
    givenUp.current = false;
    return () => {
      controller.abort();
      engine.current?.destroy();
      engine.current = undefined;
      track.current = undefined;
      opening.current = false;
      current.current.onDrawn(false);
    };
  }, []);

  const giveUp = (reason: string) => {
    givenUp.current = true;
    engine.current?.destroy();
    engine.current = undefined;
    current.current.onDrawn(false);
    current.current.onGivenUp(reason);
  };

  const drawable = (text: string) => {
    if (ownFonts.current || !needsSystemFonts(text)) return true;
    giveUp("its script needs a font it does not carry");
    return false;
  };

  const open = async (signal: AbortSignal) => {
    const loaded = await Promise.all(current.current.fonts.map((font) => loadFont(font, signal)));
    const fonts = loaded.filter((font) => font !== undefined);
    const element = video.current;
    if (!signal.aborted) opening.current = false;
    if (signal.aborted || !element || !host.current || track.current === undefined) return;
    ownFonts.current = fonts.length > 0;
    if (!drawable(track.current)) return;
    try {
      engine.current = new AssCanvas({
        video: element,
        host: host.current,
        track: track.current,
        fonts,
        sourceTime: (time) => {
          const now = current.current;
          return (time + now.start - now.delay - now.sync) / now.stretch;
        },
        onDrawn: () => current.current.onDrawn(true),
        onFailed: giveUp,
      });
      engine.current.setHidden(current.current.hidden);
    } catch (error) {
      giveUp(error instanceof Error ? error.message : String(error));
    }
  };

  useEffect(() => {
    if (!url || givenUp.current) return;
    const controller = new AbortController();
    // The plain text may already know more than the track that is drawn.
    const retire = () => {
      track.current = undefined;
      if (!engine.current) return;
      engine.current.retire();
      current.current.onDrawn(false);
    };
    const late = setTimeout(retire, RETRY_MS);
    const read = async () => {
      const response = await fetch(url, { signal: controller.signal }).catch(() => undefined);
      // Not an ASS file: nothing to draw, and nothing went wrong.
      if (response?.status === 406) { givenUp.current = true; return true; }
      const text = response?.ok ? await response.text().catch(() => undefined) : undefined;
      if (text === undefined || controller.signal.aborted) return false;
      clearTimeout(late);
      track.current = text;
      if (engine.current) { if (drawable(text)) engine.current?.setTrack(text); }
      else if (!opening.current && mounted.current) {
        opening.current = true;
        await open(mounted.current.signal);
      }
      return true;
    };
    let retry: ReturnType<typeof setTimeout> | undefined;
    void read().then((done) => {
      if (done || controller.signal.aborted) return;
      retire();
      retry = setTimeout(() => void read(), RETRY_MS);
    });
    return () => { controller.abort(); clearTimeout(retry); clearTimeout(late); };
  }, [url, revision]);

  useEffect(() => { engine.current?.setHidden(hidden); }, [hidden]);
  useEffect(() => { engine.current?.redraw(); }, [start, delay, sync, stretch, layout]);

  return <div ref={host} className="player-styled-subtitles" />;
}

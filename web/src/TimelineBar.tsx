import { useEffect, useRef, useState } from "react";
import { guardChildRequest } from "./api";
import { t, type Key } from "./i18n";
import { chapterAt, chapterLabel } from "./player-chapters";
import { activeSegment, type SegmentKind } from "./player-segments";
import type { IntroSegments, PlaybackChapter } from "./types";

const SEGMENT_KINDS = ["intro", "recap", "outro"] as const;

const SEGMENT_KEY: Record<SegmentKind, Key> = {
  intro: "player.segmentIntro",
  recap: "player.segmentRecap",
  outro: "player.segmentOutro",
};

export const fmt = (seconds: number) => !Number.isFinite(seconds) ? "0:00" : `${Math.floor(seconds / 3600) ? `${Math.floor(seconds / 3600)}:` : ""}${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

/** Native range thumbs are the only draggable part on iOS. A press anywhere on
 *  the track grabs the current position; the finger then nudges it by how far
 *  it moves, instead of jumping to the press point. A tap still seeks there. */
const TAP_PX = 10;

const timeAtClientX = (clientX: number, track: HTMLElement, max: number) => {
  const rect = track.getBoundingClientRect();
  if (rect.width <= 0 || max <= 0) return 0;
  return Math.min(max, Math.max(0, ((clientX - rect.left) / rect.width) * max));
};

const timeFromDelta = (clientX: number, track: HTMLElement, startX: number, startValue: number, max: number) => {
  const width = track.getBoundingClientRect().width;
  if (width <= 0 || max <= 0) return startValue;
  return Math.min(max, Math.max(0, startValue + ((clientX - startX) / width) * max));
};

function PreviewFrame({ sessionId, time }: { sessionId: string; time: number }) {
  const [image, setImage] = useState<string>();
  const bucket = useRef(0);
  bucket.current = Math.floor(time / 5) * 5;
  useEffect(() => {
    guardChildRequest("GET", `/api/playback/${encodeURIComponent(sessionId)}/preview`);
    const controller = new AbortController();
    let objectUrl: string | undefined;
    let previous: number | undefined;
    let timer: ReturnType<typeof setTimeout>;
    setImage(undefined);
    const refresh = async () => {
      let delay = 250;
      try {
        const at = bucket.current;
        if (at !== previous) {
          const response = await fetch(`/api/playback/${encodeURIComponent(sessionId)}/preview?time=${at}`, { signal: controller.signal });
          if (response.status === 200) {
            const blob = await response.blob();
            if (controller.signal.aborted) return;
            if (objectUrl) URL.revokeObjectURL(objectUrl);
            objectUrl = URL.createObjectURL(blob);
            setImage(objectUrl);
            previous = at;
          } else delay = 1000;
        }
      } catch { delay = 1000; }
      if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), delay);
    };
    timer = setTimeout(() => void refresh(), 250);
    return () => { clearTimeout(timer); controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [sessionId]);
  return image ? <img src={image} alt="" /> : null;
}

export function TimelineBar({ value, max, sessionId, chapters, segments = null, disabled = false, onScrub, onSeek, onReveal }: {
  value: number; max: number; sessionId?: string; chapters?: PlaybackChapter[]; segments?: IntroSegments | null; disabled?: boolean; onScrub: (value: number | null) => void; onSeek: (value: number) => void; onReveal?: () => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startValue: number; moved: boolean } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const maxRef = useRef(max);
  const valueRef = useRef(value);
  const onScrubRef = useRef(onScrub);
  const onSeekRef = useRef(onSeek);
  const onRevealRef = useRef(onReveal);
  maxRef.current = max;
  valueRef.current = value;
  onScrubRef.current = onScrub;
  onSeekRef.current = onSeek;
  onRevealRef.current = onReveal;

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const track = trackRef.current;
      if (!track) return;
      event.preventDefault();
      onRevealRef.current?.();
      if (!drag.moved && Math.abs(event.clientX - drag.startX) < TAP_PX) return;
      drag.moved = true;
      onScrubRef.current(timeFromDelta(event.clientX, track, drag.startX, drag.startValue, maxRef.current));
    };
    const onUp = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const track = trackRef.current;
      dragRef.current = null;
      setDragging(false);
      if (!track) { onScrubRef.current(null); return; }
      if (event.type === "pointercancel") { onScrubRef.current(null); return; }
      if (drag.moved) onSeekRef.current(timeFromDelta(event.clientX, track, drag.startX, drag.startValue, maxRef.current));
      else onSeekRef.current(timeAtClientX(event.clientX, track, maxRef.current));
    };
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, []);

  const percent = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  const previewTime = dragging ? value : hover ?? 0;
  const previewChapter = chapterAt(chapters, previewTime);
  const previewSegment = activeSegment(segments, previewTime);
  return <div
    ref={trackRef}
    className={`timeline-bar${dragging ? " scrubbing" : ""}`}
    role="slider"
    tabIndex={disabled ? -1 : 0}
    aria-disabled={disabled || undefined}
    aria-label={t("player.position")}
    aria-valuemin={0}
    aria-valuemax={Math.round(max)}
    aria-valuenow={Math.round(Math.min(value, max))}
    aria-valuetext={fmt(value)}
    onPointerMove={(event) => { if (!dragRef.current && event.pointerType === "mouse") setHover(timeAtClientX(event.clientX, event.currentTarget, max)); }}
    onPointerLeave={() => setHover(null)}
    onPointerDown={(event) => {
      if (event.button !== 0 || disabled) return;
      setHover(null);
      event.preventDefault();
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* pointer already gone */ }
      dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startValue: valueRef.current, moved: false };
      setDragging(true);
      onReveal?.();
      onScrub(valueRef.current);
    }}>
    <div className="timeline-rail" aria-hidden="true">
      {chapters?.map((chapter) => chapter.start > 0 && chapter.start < max
        ? <i key={chapter.start} className="timeline-chapter" style={{ left: `${chapter.start / max * 100}%` }} aria-hidden="true" />
        : null)}
      <i className="timeline-fill" style={{ width: `${percent}%` }} />
      {max > 0 && SEGMENT_KINDS.map((kind) => {
        const range = segments?.[kind];
        if (!range || range.start >= max) return null;
        const end = Math.min(range.end, max);
        return <i key={kind} className="timeline-segment" data-kind={kind}
          style={{ left: `${range.start / max * 100}%`, width: `${(end - range.start) / max * 100}%` }} />;
      })}
      <b className="timeline-thumb" style={{ left: `${percent}%` }} />
    </div>
    {(dragging || hover !== null) && <span className="timeline-preview" style={{ left: `clamp(80px, ${max > 0 ? (dragging ? value : hover ?? 0) / max * 100 : 0}%, calc(100% - 80px))` }}>
      {sessionId && <PreviewFrame sessionId={sessionId} time={previewTime} />}
      <span>{fmt(previewTime)}</span>
      {previewChapter >= 0 && <small>{chapterLabel(chapters!, previewChapter)}</small>}
      {previewSegment && <small>{t(SEGMENT_KEY[previewSegment.kind])}</small>}
    </span>}
  </div>;
}

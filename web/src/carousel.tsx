import { useEffect, useLayoutEffect, useRef, useState, type JSX, type ReactNode, type RefObject } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { t } from "./i18n";
import { toCssPx } from "./ui-scale";

export const DRAG_THRESHOLD_PX = 6;

type Attachment = {
  element: HTMLElement;
  enabled: boolean;
  cleanup: () => void;
};

/** Mouse drag-to-scroll on a horizontal strip. Touch and pen stay native. */
export function useCarouselDrag(strip: RefObject<HTMLElement | null>, enabled = true): void {
  const attachment = useRef<Attachment | null>(null);

  useEffect(() => {
    const element = strip.current;
    if (attachment.current?.element === element && attachment.current.enabled === enabled) return;
    attachment.current?.cleanup();
    attachment.current = null;
    if (!element || !enabled) return;
    const scroller = element;

    type Candidate = {
      pointerId: number;
      startX: number;
      startY: number;
      startScrollLeft: number;
      dragging: boolean;
    };

    let candidate: Candidate | null = null;
    let clickCleanup: (() => void) | null = null;

    const clearClickSuppressor = () => {
      clickCleanup?.();
      clickCleanup = null;
    };

    const removeWindowListeners = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
    };

    const finish = (suppressClick: boolean) => {
      const current = candidate;
      candidate = null;
      removeWindowListeners();
      scroller.classList.remove("carousel-dragging");
      if (current) {
        try {
          scroller.releasePointerCapture(current.pointerId);
        } catch {
          // Capture may already have ended.
        }
      }
      if (!suppressClick || !current?.dragging) return;

      clearClickSuppressor();
      const swallowClick = (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        clearClickSuppressor();
      };
      const timer = window.setTimeout(clearClickSuppressor, 0);
      clickCleanup = () => {
        window.clearTimeout(timer);
        scroller.removeEventListener("click", swallowClick, true);
      };
      scroller.addEventListener("click", swallowClick, true);
    };

    function onPointerMove(event: PointerEvent) {
      if (!candidate || event.pointerId !== candidate.pointerId) return;
      const dx = event.clientX - candidate.startX;
      const dy = event.clientY - candidate.startY;
      if (!candidate.dragging) {
        if (Math.abs(dy) > DRAG_THRESHOLD_PX && Math.abs(dy) > Math.abs(dx)) {
          candidate = null;
          removeWindowListeners();
          return;
        }
        if (Math.abs(dx) < DRAG_THRESHOLD_PX || Math.abs(dx) <= Math.abs(dy)) return;

        candidate.dragging = true;
        try {
          scroller.setPointerCapture(candidate.pointerId);
        } catch {
          // Pointer capture is optional for the drag to keep working.
        }
        scroller.classList.add("carousel-dragging");
        window.getSelection()?.removeAllRanges();
      }
      scroller.scrollLeft = candidate.startScrollLeft - toCssPx(dx);
      event.preventDefault();
    }

    function onPointerEnd(event: PointerEvent) {
      if (!candidate || event.pointerId !== candidate.pointerId) return;
      finish(true);
    }

    const onLostPointerCapture = (event: PointerEvent) => {
      if (!candidate || event.pointerId !== candidate.pointerId) return;
      finish(true);
    };

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (event.pointerType !== "mouse" || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey
        || target === scroller || !(target instanceof Element)
        || target.closest(".browse-menu, .browse-actions, input, select, textarea")
        || scroller.scrollWidth <= scroller.clientWidth + 1) return;

      candidate = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startScrollLeft: scroller.scrollLeft,
        dragging: false,
      };
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerEnd);
      window.addEventListener("pointercancel", onPointerEnd);
    };

    const onDragStart = (event: DragEvent) => {
      event.preventDefault();
    };

    scroller.addEventListener("pointerdown", onPointerDown);
    scroller.addEventListener("dragstart", onDragStart);
    scroller.addEventListener("lostpointercapture", onLostPointerCapture);
    attachment.current = {
      element: scroller,
      enabled,
      cleanup: () => {
        removeWindowListeners();
        clearClickSuppressor();
        candidate = null;
        scroller.classList.remove("carousel-dragging");
        scroller.removeEventListener("pointerdown", onPointerDown);
        scroller.removeEventListener("dragstart", onDragStart);
        scroller.removeEventListener("lostpointercapture", onLostPointerCapture);
      },
    };
  });

  useEffect(() => () => {
    attachment.current?.cleanup();
    attachment.current = null;
  }, []);
}

/** Wraps one strip element (passed as the only child, carrying `ref={strip}`) and draws the
 *  edge arrows; also applies useCarouselDrag unless drag is false. */
export function Carousel({ strip, drag = true, arrows = true, children }: {
  strip: RefObject<HTMLElement | null>;
  drag?: boolean;
  arrows?: boolean;
  children: ReactNode;
}): JSX.Element {
  const [previousHidden, setPreviousHidden] = useState(true);
  const [nextHidden, setNextHidden] = useState(true);
  const hidden = useRef({ previous: true, next: true });
  useCarouselDrag(strip, drag);

  const updateArrows = () => {
    const element = strip.current;
    if (!element) {
      if (!hidden.current.previous) {
        hidden.current.previous = true;
        setPreviousHidden(true);
      }
      if (!hidden.current.next) {
        hidden.current.next = true;
        setNextHidden(true);
      }
      return;
    }
    const overflows = element.scrollWidth > element.clientWidth + 1;
    const previous = !overflows || element.scrollLeft <= 1;
    const next = !overflows || element.scrollLeft + element.clientWidth >= element.scrollWidth - 1;
    if (hidden.current.previous !== previous) {
      hidden.current.previous = previous;
      setPreviousHidden(previous);
    }
    if (hidden.current.next !== next) {
      hidden.current.next = next;
      setNextHidden(next);
    }
  };

  useLayoutEffect(() => {
    updateArrows();
  });

  useEffect(() => {
    const element = strip.current;
    if (!element || !arrows) return;
    updateArrows();
    element.addEventListener("scroll", updateArrows, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateArrows);
    observer?.observe(element);
    return () => {
      element.removeEventListener("scroll", updateArrows);
      observer?.disconnect();
    };
  });

  const scroll = (direction: -1 | 1) => {
    const element = strip.current;
    if (!element) return;
    const firstCard = element.firstElementChild as HTMLElement | null;
    const fittedStep = element.clientWidth - (firstCard?.offsetWidth ?? 0);
    const step = fittedStep > 0 ? fittedStep : element.clientWidth;
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    element.scrollBy({ left: direction * step, behavior: reducedMotion ? "auto" : "smooth" });
  };

  return <div className="carousel">
    {children}
    {arrows && <>
      <button type="button" className="carousel-arrow previous" tabIndex={-1} aria-hidden="true"
        title={t("carousel.previous")} hidden={previousHidden} onClick={() => scroll(-1)}>
        <ChevronLeft/>
      </button>
      <button type="button" className="carousel-arrow next" tabIndex={-1} aria-hidden="true"
        title={t("carousel.next")} hidden={nextHidden} onClick={() => scroll(1)}>
        <ChevronRight/>
      </button>
    </>}
  </div>;
}

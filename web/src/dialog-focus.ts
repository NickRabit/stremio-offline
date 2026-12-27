import { useEffect, useRef, type RefObject } from "react";
import { coverInApp } from "./embedded";

// Where the keyboard last stood outside a dialog, from the control up to the body. A dialog opened
// from a menu outlives its opener, and then the nearest thing still there takes the focus back.
let trail: Element[] = [];
// The last move of the focus. A field with autoFocus takes it before the dialog's effect runs,
// and only this still knows which control opened the dialog.
let moved: { to: EventTarget | null; from: EventTarget | null } = { to: null, from: null };
if (typeof document !== "undefined") {
  document.addEventListener("focusin", ({ target, relatedTarget }) => {
    moved = { to: target, from: relatedTarget };
    if (!(target instanceof HTMLElement) || target.closest('[role="dialog"]')) return;
    trail = [];
    if (target.matches(":focus-visible")) for (let node: Element | null = target; node && node !== document.body; node = node.parentElement) trail.push(node);
  });
  document.addEventListener("pointerdown", () => { trail = []; }, true);
}
const survivor = (path: Element[]) => {
  const place = path.find((node) => node.isConnected && node.getClientRects().length > 0);
  // A menu hangs next to its own button; anything larger than that is no longer the same place.
  return path.indexOf(place!) > 4 ? undefined
    : place?.querySelector<HTMLElement>('button.browse-menu,[aria-haspopup],[aria-expanded]') ?? undefined;
};

// `onEscape`, when given, closes the dialog on Escape -- only the topmost modal
// hears it, so a dialog opened over another one closes alone.
export function useDialogFocus(ref: RefObject<HTMLElement | null>, onEscape?: () => void) {
  const escape = useRef(onEscape);
  escape.current = onEscape;
  useEffect(() => ref.current ? coverInApp(ref.current.classList.contains("confirm-overlay") ? "question" : "dialog") : undefined, [ref]);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const opened = trail;
    const active = document.activeElement;
    const before = active && dialog.contains(active) && moved.to === active ? moved.from : active;
    const previous = before instanceof HTMLElement ? before : null;
    const controls = () => [...dialog.querySelectorAll<HTMLElement>(
      'button:not([disabled]),a[href],input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
    )].filter((node) => node.tabIndex >= 0 && !node.matches(":disabled") && node.getClientRects().length > 0 && !node.closest('[hidden],[inert]') && getComputedStyle(node).visibility !== "hidden");
    if (!dialog.contains(document.activeElement)) (controls()[0] ?? dialog).focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if ([...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].at(-1) !== dialog) return;
      if (event.key === "Escape" && escape.current && !event.isComposing) { event.preventDefault(); event.stopPropagation(); escape.current(); return; }
      if (event.key !== "Tab") return;
      const available = controls();
      const first = available[0];
      const last = available.at(-1);
      const outside = document.activeElement === dialog || !dialog.contains(document.activeElement);
      if (!first) { event.preventDefault(); dialog.focus(); }
      else if (event.shiftKey && (outside || document.activeElement === first)) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (outside || document.activeElement === last)) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey, true);
    // A form that saves disables its controls or makes its body inert, and the browser drops the
    // focus of such a control. Once it is enabled again it takes the focus back, unless something else has it by then.
    const blocked = (node: HTMLElement) => node.matches(":disabled") || Boolean(node.closest("[inert]"));
    let held: HTMLElement | null = null;
    let handBack = 0;
    const onDisabled = new MutationObserver(() => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && dialog.contains(active) && blocked(active)) { held = active; return; }
      if (!held || (held.isConnected && blocked(held))) return;
      const back = held;
      held = null;
      // The dialog itself may place the focus after an answer; it goes first.
      handBack = window.setTimeout(() => { if (back.isConnected && document.activeElement === document.body) back.focus({ preventScroll: true }); });
    });
    onDisabled.observe(dialog, { subtree: true, attributes: true, attributeFilter: ["disabled", "inert"] });
    return () => {
      document.removeEventListener("keydown", onKey, true);
      onDisabled.disconnect();
      window.clearTimeout(handBack);
      const astray = () => document.activeElement === document.body || dialog.contains(document.activeElement);
      if (previous?.isConnected && astray()) previous.focus({ preventScroll: true });
      // An opener that is gone, or hidden with its menu, takes no focus.
      if (astray()) survivor(opened)?.focus({ preventScroll: true });
    };
  }, [ref]);
}

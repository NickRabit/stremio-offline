import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { freeWindow } from "./embedded";
import { toCssPx } from "./ui-scale";

/** One of the title's own actions that opens a list of choices, of which at most one holds. */
export function TitleMenu<T extends string | number | null>({ icon, label, title, name, disabled = false, columns = 1, short, choices, chosen, hint, failure, onChoose }: {
  icon: ReactNode;
  label: string;
  title: string;
  /** What the button and its menu are called for a screen reader. */
  name: string;
  disabled?: boolean;
  /** Draws the short choices side by side, this many in a row. */
  columns?: number;
  /** Stands for the icon where the row shows icons alone. */
  short?: string;
  choices: ReadonlyArray<{ value: T; label: string; name?: string; wide?: boolean }>;
  chosen: T | undefined;
  hint?: string;
  /** Said when `onChoose` answers false or fails. */
  failure: string;
  onChoose: (value: T) => void | Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  const saves = useRef(0);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);

  const place = useCallback(() => {
    const triggerBox = trigger.current?.getBoundingClientRect();
    const menuBox = menu.current?.getBoundingClientRect();
    if (!triggerBox || !menuBox) return;
    const left = Math.max(8, Math.min(window.innerWidth - menuBox.width - 8, triggerBox.right - menuBox.width));
    const below = triggerBox.bottom + 4;
    const free = freeWindow();
    const top = below + menuBox.height <= free.bottom - 8
      ? below
      : Math.max(free.top + 8, triggerBox.top - menuBox.height - 4);
    setPosition((current) => {
      const next = { left: toCssPx(left), top: toCssPx(top) };
      return current && current.left === next.left && current.top === next.top ? current : next;
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    place();
  }, [open, place, hint]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        trigger.current?.focus();
      }
    };
    const onOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menu.current?.contains(target) || trigger.current?.contains(target)) return;
      setOpen(false);
    };
    const follow = (event: Event) => {
      if (event.target instanceof Node && menu.current?.contains(event.target)) return;
      const box = trigger.current?.getBoundingClientRect();
      if (!box || box.bottom <= 0 || box.top >= window.innerHeight) setOpen(false);
      else place();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("click", onOutside, true);
    window.addEventListener("resize", follow);
    window.addEventListener("scroll", follow, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("click", onOutside, true);
      window.removeEventListener("resize", follow);
      window.removeEventListener("scroll", follow, true);
    };
  }, [open, place]);

  useEffect(() => {
    if (open && position) (menu.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? menu.current?.querySelector<HTMLElement>('[role="menuitemradio"]'))?.focus({ preventScroll: true });
  }, [open, position !== null]);

  const navigate = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      trigger.current?.focus();
      setOpen(false);
      return;
    }
    const items = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)') ?? []);
    if (!items.length) return;
    const focused = items.findIndex((item) => item === document.activeElement);
    let next: number;
    switch (event.key) {
      case "ArrowDown": next = focused === items.length - 1 ? 0 : Math.min(focused + columns, items.length - 1); break;
      case "ArrowUp": next = focused === 0 ? items.length - 1 : Math.max(focused - columns, 0); break;
      case "ArrowRight": if (columns === 1) return; next = (focused + 1) % items.length; break;
      case "ArrowLeft": if (columns === 1) return; next = (focused - 1 + items.length) % items.length; break;
      case "Home": next = 0; break;
      case "End": next = items.length - 1; break;
      default: return;
    }
    event.preventDefault();
    items[next]?.focus();
  };
  const choose = async (value: T) => {
    const ticket = ++saves.current;
    setOpen(false);
    trigger.current?.focus();
    setFailed(false);
    try {
      if (await onChoose(value) === false && ticket === saves.current) setFailed(true);
    } catch {
      if (ticket === saves.current) setFailed(true);
    }
  };

  return <>
    <button
      ref={trigger}
      type="button"
      className="title-action"
      disabled={disabled}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={name}
      title={title}
      onClick={() => setOpen((value) => !value)}
    >
      {icon}{short !== undefined && <span className="title-action-short">{short}</span>}<span className="title-action-label">{label}</span>
    </button>
    {failed && <span className="title-status-error" role="alert">{failure}</span>}
    {open && createPortal(
      <div
        ref={menu}
        className={`dl-menu title-status-menu${columns > 1 ? " in-columns" : ""}`}
        role="menu"
        aria-label={name}
        onKeyDown={navigate}
        style={{ ...(position ? { left: position.left, top: position.top } : { visibility: "hidden", left: 8, top: 8 }), ...(columns > 1 ? { gridTemplateColumns: `repeat(${columns},1fr)` } : {}) }}
      >
        {choices.map((choice) => (
          <button
            key={choice.value ?? "none"}
            type="button"
            role="menuitemradio"
            aria-checked={chosen === choice.value}
            aria-label={choice.name}
            className={choice.wide ? "wide" : undefined}
            onClick={() => void choose(choice.value)}
          >
            {choice.label}
          </button>
        ))}
        {hint && <p className="title-status-hint">{hint}</p>}
      </div>,
      document.body,
    )}
  </>;
}

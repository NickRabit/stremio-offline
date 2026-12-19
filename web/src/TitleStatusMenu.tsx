import { Bookmark } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { t } from "./i18n";
import { toCssPx } from "./ui-scale";
import type { TitleStatus, TitleStatusAnswer } from "./types";

const choices: Array<{ value: TitleStatus | null; label: string }> = [
  { value: "watching", label: "titleStatus.watching" },
  { value: "planned", label: "titleStatus.planned" },
  { value: "finished", label: "titleStatus.finished" },
  { value: "dropped", label: "titleStatus.dropped" },
  { value: null, label: "titleStatus.none" },
];

export function TitleStatusMenu({ answer, onTitleStatus }: {
  answer: TitleStatusAnswer | null;
  onTitleStatus: (status: TitleStatus | null) => void | Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  const saves = useRef(0);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const shown = answer?.status ?? null;
  const explicit = answer?.explicit === true ? shown : null;
  const label = shown ? t(`titleStatus.${shown}`) : t("titleStatus.action");
  const title = answer?.status && !answer.explicit
    ? `${label} · ${t("titleStatus.fromWatching")}`
    : label;

  const place = useCallback(() => {
    const triggerBox = trigger.current?.getBoundingClientRect();
    const menuBox = menu.current?.getBoundingClientRect();
    if (!triggerBox || !menuBox) return;
    const left = Math.max(8, Math.min(window.innerWidth - menuBox.width - 8, triggerBox.right - menuBox.width));
    const below = triggerBox.bottom + 4;
    const top = below + menuBox.height <= window.innerHeight - 8
      ? below
      : Math.max(8, triggerBox.top - menuBox.height - 4);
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
  }, [open, place, shown]);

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
    if (open && position) menu.current?.querySelector<HTMLElement>('[role="menuitemradio"]')?.focus({ preventScroll: true });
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
      case "ArrowDown": next = (focused + 1) % items.length; break;
      case "ArrowUp": next = (focused - 1 + items.length) % items.length; break;
      case "Home": next = 0; break;
      case "End": next = items.length - 1; break;
      default: return;
    }
    event.preventDefault();
    items[next]?.focus();
  };
  const choose = async (status: TitleStatus | null) => {
    const ticket = ++saves.current;
    setOpen(false);
    trigger.current?.focus();
    setFailed(false);
    try {
      if (await onTitleStatus(status) === false && ticket === saves.current) setFailed(true);
    } catch {
      if (ticket === saves.current) setFailed(true);
    }
  };

  return <>
    <button
      ref={trigger}
      type="button"
      className="title-action"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={t("titleStatus.menu")}
      title={title}
      onClick={() => setOpen((value) => !value)}
    >
      <Bookmark aria-hidden="true"/><span className="title-action-label">{label}</span>
    </button>
    {failed && <span className="title-status-error" role="alert">{t("titleStatus.failed")}</span>}
    {open && createPortal(
      <div
        ref={menu}
        className="dl-menu title-status-menu"
        role="menu"
        aria-label={t("titleStatus.menu")}
        onKeyDown={navigate}
        style={position ? { left: position.left, top: position.top } : { visibility: "hidden", left: 8, top: 8 }}
      >
        {choices.map((choice) => (
          <button
            key={choice.value ?? "none"}
            type="button"
            role="menuitemradio"
            aria-checked={explicit === choice.value}
            onClick={() => void choose(choice.value)}
          >
            {t(choice.label as Parameters<typeof t>[0])}
          </button>
        ))}
        {shown === "dropped" && <p className="title-status-hint">{t("titleStatus.droppedHint")}</p>}
      </div>,
      document.body,
    )}
  </>;
}

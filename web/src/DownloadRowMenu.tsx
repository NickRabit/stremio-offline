import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { toCssPx } from "./ui-scale";

export interface DownloadMenuItem {
  key: string;
  label: string;
  count?: number;
  disabled?: boolean;
  danger?: boolean;
  onSelect: () => void;
}

export function DownloadRowMenu({ open, label, groups, trigger, onClose }: {
  open: boolean;
  label: string;
  groups: DownloadMenuItem[][];
  trigger: RefObject<HTMLButtonElement | null>;
  onClose: (focusTrigger: boolean) => void;
}) {
  const menu = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const visibleGroups = groups.filter((group) => group.length > 0);

  // Places the menu beside its trigger, inside the viewport.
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
  }, [trigger]);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    place();
  }, [open, place, visibleGroups.length]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose(true);
      }
    };
    const onOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menu.current?.contains(target) || trigger.current?.contains(target)) return;
      onClose(false);
    };
    // The page moving under the menu (a touch scroll, a browser scrolling the
    // trigger into view) follows the trigger instead of closing the menu; it
    // closes only once the trigger is gone from the viewport.
    const follow = (event: Event) => {
      if (event.target instanceof Node && menu.current?.contains(event.target)) return;
      const box = trigger.current?.getBoundingClientRect();
      if (!box || box.bottom <= 0 || box.top >= window.innerHeight) onClose(false);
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
  }, [open, onClose, trigger, place]);

  useEffect(() => {
    if (open && position) menu.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
  }, [open, position !== null]);

  if (!open) return null;
  return createPortal(
    <div
      ref={menu}
      className="dl-menu"
      role="menu"
      aria-label={label}
      style={position ? { left: position.left, top: position.top } : { visibility: "hidden", left: 8, top: 8 }}
    >
      {visibleGroups.map((group, groupIndex) => (
        <div className="dl-menu-group" key={groupIndex}>
          {groupIndex > 0 && <div className="dl-menu-separator" role="separator"/>}
          {group.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              className={item.danger ? "danger" : undefined}
              disabled={item.disabled}
              onClick={() => {
                onClose(true);
                item.onSelect();
              }}
            >
              <span>{item.label}</span>
              {item.count != null && <i>{item.count}</i>}
            </button>
          ))}
        </div>
      ))}
    </div>,
    document.body,
  );
}

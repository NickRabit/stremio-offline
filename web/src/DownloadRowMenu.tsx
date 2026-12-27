import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { freeWindow } from "./embedded";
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
    const free = freeWindow();
    const top = below + menuBox.height <= free.bottom - 8
      ? below
      : Math.max(free.top + 8, triggerBox.top - menuBox.height - 4);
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

  // A poll can move the row away (into a collapsed section, another page):
  // a menu whose trigger is gone must not keep offering its actions.
  // The trigger the menu opened from; a row that re-renders into another section
  // gets a new button, and a menu left at the old one's place must go.
  const openedFrom = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!open) {
      openedFrom.current = null;
      return;
    }
    const button = trigger.current;
    if (!openedFrom.current) openedFrom.current = button;
    if (button && button.isConnected && button === openedFrom.current) return;
    const hadFocus = menu.current?.contains(document.activeElement) || document.activeElement === document.body;
    onClose(false);
    if (hadFocus && button?.isConnected) button.focus({ preventScroll: true });
  });

  const navigate = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      // Tab continues from the trigger, not from the portal at the end of the page.
      trigger.current?.focus();
      onClose(false);
      return;
    }
    const items = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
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
      onKeyDown={navigate}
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

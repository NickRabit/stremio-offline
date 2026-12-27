import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useDialogFocus } from "./dialog-focus";

let host: HTMLDivElement;
let root: Root;
let trigger: HTMLButtonElement;
const onEscape = vi.fn();
function Dialog({ escape = false }: { escape?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref, escape ? onEscape : undefined);
  return <div ref={ref} role="dialog" aria-modal="true" tabIndex={-1}>
    <button>First</button><button disabled>Disabled</button><button hidden>Hidden</button><button>Last</button>
  </div>;
}
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
  trigger = document.createElement("button"); document.body.append(trigger); trigger.focus();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  act(() => root.render(<Dialog/>));
});
afterEach(() => { act(() => root.unmount()); host.remove(); trigger.remove(); vi.restoreAllMocks(); });
const tab = (shiftKey = false) => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true }));
it("tells the phone app while a dialog covers the page", () => {
  const postMessage = vi.fn();
  vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1.0" });
  vi.stubGlobal("webkit", { messageHandlers: { stremioOffline: { postMessage } } });
  act(() => root.render(null));
  act(() => root.render(<Dialog/>));
  expect(postMessage.mock.calls).toEqual([[{ type: "cover", by: null }], [{ type: "cover", by: "dialog" }]]);
  vi.unstubAllGlobals();
});
it("focuses the first control and wraps Tab in both directions", () => {
  const buttons = host.querySelectorAll("button");
  expect(document.activeElement).toBe(buttons[0]);
  tab(true); expect(document.activeElement).toBe(buttons[3]);
  tab(); expect(document.activeElement).toBe(buttons[0]);
});
it("returns focus to the opening control on close", () => {
  act(() => root.render(null)); expect(document.activeElement).toBe(trigger);
});
it("returns focus to the opening control when a field took it with autoFocus", () => {
  function Prefocused() {
    const ref = useRef<HTMLDivElement>(null);
    useDialogFocus(ref);
    return <div ref={ref} role="dialog" aria-modal="true" tabIndex={-1}><button>First</button><input autoFocus/></div>;
  }
  act(() => root.render(null));
  trigger.focus();
  act(() => root.render(<Prefocused/>));
  expect(document.activeElement).toBe(host.querySelector("input"));
  act(() => root.render(null));
  expect(document.activeElement).toBe(trigger);
});
it("recovers focus that was moved outside the modal", () => {
  trigger.focus(); tab(); expect(document.activeElement).toBe(host.querySelector("button"));
});
it("leaves a newer modal in control", () => {
  const next = document.createElement("div"); next.setAttribute("role", "dialog"); next.setAttribute("aria-modal", "true");
  next.innerHTML = '<button>Newer</button>'; document.body.append(next);
  const button = next.querySelector("button")!; button.focus(); tab(); expect(document.activeElement).toBe(button); next.remove();
});

const escape = () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
it("closes on Escape only when asked to, and only as the topmost modal", () => {
  onEscape.mockClear();
  escape(); expect(onEscape).not.toHaveBeenCalled();
  act(() => root.render(<Dialog escape/>));
  escape(); expect(onEscape).toHaveBeenCalledTimes(1);
  const next = document.createElement("div"); next.setAttribute("role", "dialog"); next.setAttribute("aria-modal", "true");
  next.innerHTML = '<button>Newer</button>'; document.body.append(next);
  next.querySelector("button")!.focus(); escape(); expect(onEscape).toHaveBeenCalledTimes(1); next.remove();
});

it("hands the focus back to a control that was disabled while the form saved", async () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  const [first, , , last] = host.querySelectorAll("button");
  last!.focus();
  last!.disabled = true;
  await settle();
  // A browser drops the focus of a disabled control on its own; jsdom does not.
  last!.blur();
  await settle(); expect(document.activeElement).toBe(document.body);
  last!.disabled = false;
  await vi.waitFor(() => expect(document.activeElement).toBe(last));
  last!.disabled = true;
  await settle();
  first!.focus();
  last!.disabled = false;
  await settle(); expect(document.activeElement).toBe(first);
});

it("hands the focus back to a control whose part of the dialog was inert while it saved", async () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  const last = host.querySelectorAll("button")[3]!;
  const body = last.parentElement!;
  last.focus();
  body.setAttribute("inert", "");
  await settle();
  // A browser drops the focus inside an inert part on its own; jsdom does not.
  last.blur();
  body.removeAttribute("inert");
  await vi.waitFor(() => expect(document.activeElement).toBe(last));
});

it("keeps an all-disabled dialog focused and recovers when a control enables", () => {
  for (const button of host.querySelectorAll("button")) button.disabled = true;
  trigger.focus(); tab(); expect(document.activeElement).toBe(host.querySelector('[role="dialog"]'));
  host.querySelector("button")!.disabled = false;
  tab(true); expect(document.activeElement).toBe(host.querySelector("button"));
});

/** Every modal dialog keeps keyboard focus inside itself and hands it back on close. Read from
 *  the source because most of them only mount deep inside a page; a new modal that forgets the
 *  hook fails here. The player and the trailer manage focus of their own on purpose. */
it("is used by every modal dialog", () => {
  const exempt = new Set(["Player.tsx", "TrailerPlayer.tsx"]);
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const missing = readdirSync(dir)
    .filter((name) => name.endsWith(".tsx") && !name.endsWith(".test.tsx") && !exempt.has(name))
    .filter((name) => {
      const text = readFileSync(path.join(dir, name), "utf8");
      return text.includes('aria-modal="true"') && !text.includes("useDialogFocus(");
    });
  expect(missing).toEqual([]);
});

it("returns to the menu's own button when the item that opened the dialog is gone", () => {
  act(() => root.render(null));
  const tile = document.createElement("div");
  tile.innerHTML = '<button class="browse-menu">More</button><span><button>Rename</button></span>';
  document.body.append(tile);
  const item = tile.querySelector<HTMLButtonElement>("span button")!;
  item.focus();
  act(() => root.render(<Dialog/>));
  item.parentElement!.remove();
  act(() => root.render(null));
  expect(document.activeElement).toBe(tile.querySelector(".browse-menu"));
  tile.remove();
});

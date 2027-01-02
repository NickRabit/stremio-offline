import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useDialogViewport } from "./dialog-viewport";

function Dialog() {
  const overlay = useRef<HTMLDivElement | null>(null);
  useDialogViewport(overlay);
  return <div ref={overlay} data-testid="overlay">
    <p data-testid="text">Head</p>
    <div data-testid="body" style={{ overflowY: "auto", height: "40px" }}><p>Long</p></div>
  </div>;
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const drag = (target: Element) => {
  const event = new Event("touchmove", { bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event.defaultPrevented;
};

describe("useDialogViewport", () => {
  it("lets a finger drag a slider", async () => {
    await act(async () => root.render(<Dialog/>));
    const slider = document.createElement("input");
    slider.type = "range";
    host.querySelector("[data-testid=overlay]")!.appendChild(slider);
    expect(drag(slider)).toBe(false);
  });

  it("locks the page while any dialog is open and unlocks after the last", async () => {
    await act(async () => root.render(<><Dialog/><Dialog/></>));
    expect(document.documentElement.classList.contains("dialog-locked")).toBe(true);
    await act(async () => root.render(<Dialog/>));
    expect(document.documentElement.classList.contains("dialog-locked")).toBe(true);
    await act(async () => root.render(<></>));
    expect(document.documentElement.classList.contains("dialog-locked")).toBe(false);
  });

  it("cancels a drag outside a scrolling body and lets one inside it through", async () => {
    await act(async () => root.render(<Dialog/>));
    const body = document.querySelector<HTMLElement>('[data-testid="body"]')!;
    Object.defineProperty(body, "scrollHeight", { value: 200 });
    Object.defineProperty(body, "clientHeight", { value: 40 });
    expect(drag(document.querySelector('[data-testid="text"]')!)).toBe(true);
    expect(drag(body.firstElementChild!)).toBe(false);
  });

  it("scrolls as one piece and back to the field when the keyboard leaves it little room", async () => {
    const viewport = Object.assign(new EventTarget(), { height: 390, offsetTop: 0 });
    vi.stubGlobal("visualViewport", viewport);
    await act(async () => root.render(<Dialog/>));
    const overlay = document.querySelector<HTMLElement>('[data-testid="overlay"]')!;
    const field = document.createElement("input");
    overlay.append(field);
    field.scrollIntoView = vi.fn();
    field.focus();
    expect(overlay.hasAttribute("data-cramped")).toBe(false);
    viewport.height = 130;
    act(() => { viewport.dispatchEvent(new Event("resize")); });
    expect(overlay.hasAttribute("data-cramped")).toBe(true);
    expect(field.scrollIntoView).toHaveBeenCalledTimes(1);
    act(() => { viewport.dispatchEvent(new Event("scroll")); });
    expect(field.scrollIntoView).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});

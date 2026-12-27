import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { TileMenu } from "./tile-menu";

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
  vi.restoreAllMocks();
});

const open = async (menuLeft: number) => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return { left: this.classList.contains("browse-actions") ? menuLeft : 12 } as DOMRect;
  });
  await act(async () => { root.render(<main><TileMenu className="home-actions" onClose={vi.fn()}><button>Remove</button></TileMenu></main>); });
  return host.querySelector(".browse-actions")!;
};

it("opens rightwards when it would start left of the page", async () => {
  expect((await open(-17)).className).toBe("browse-actions home-actions browse-actions-start");
});

it("stays on the tile's right edge when there is room", async () => {
  expect((await open(40)).className).toBe("browse-actions home-actions");
});

it("scrolls to itself when opened at the bottom edge", async () => {
  const seen: unknown[] = [];
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value(this: HTMLElement, how: unknown) { seen.push([this.className, how]); } });
  await open(40);
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  expect(seen).toEqual([["browse-actions home-actions", { block: "nearest", inline: "nearest" }]]);
});

it("closes on Escape, returning to its trigger, and on a click outside the tile", async () => {
  const onClose = vi.fn();
  const behind = vi.fn();
  document.addEventListener("keydown", behind);
  await act(async () => {
    root.render(<main><article><button className="browse-menu">More</button><TileMenu onClose={onClose}><button>Remove</button></TileMenu></article><p>Page</p></main>);
  });
  const trigger = host.querySelector<HTMLButtonElement>(".browse-menu")!;
  trigger.click();
  expect(onClose).not.toHaveBeenCalled();
  host.querySelector<HTMLElement>("p")!.click();
  expect(onClose).toHaveBeenCalledTimes(1);
  host.querySelector<HTMLElement>("p")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(onClose).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(trigger);
  expect(behind).not.toHaveBeenCalled();
  document.removeEventListener("keydown", behind);
});
it("leaves Escape to a dialog opened above the menu", async () => {
  const onClose = vi.fn();
  const dialog = vi.fn();
  window.addEventListener("keydown", dialog);
  await act(async () => {
    root.render(<main><article><TileMenu onClose={onClose}><button>Trailer</button></TileMenu></article><section role="dialog" aria-modal="true"/></main>);
  });
  host.querySelector<HTMLElement>("article")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(onClose).not.toHaveBeenCalled();
  expect(dialog).toHaveBeenCalledTimes(1);
  window.removeEventListener("keydown", dialog);
});

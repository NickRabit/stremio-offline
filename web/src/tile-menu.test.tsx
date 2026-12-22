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
  await act(async () => { root.render(<main><TileMenu className="home-actions"><button>Remove</button></TileMenu></main>); });
  return host.querySelector(".browse-actions")!;
};

it("opens rightwards when it would start left of the page", async () => {
  expect((await open(-17)).className).toBe("browse-actions home-actions browse-actions-start");
});

it("stays on the tile's right edge when there is room", async () => {
  expect((await open(40)).className).toBe("browse-actions home-actions");
});

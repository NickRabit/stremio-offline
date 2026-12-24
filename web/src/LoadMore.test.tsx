import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LoadMore } from "./app-chrome";

let root: Root;
let host: HTMLDivElement;
let near: Array<() => void>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  near = [];
  vi.stubGlobal("IntersectionObserver", class {
    private live = true;
    constructor(callback: IntersectionObserverCallback) {
      near.push(() => { if (this.live) callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver); });
    }
    observe() { /* the test says when the end is near */ }
    disconnect() { this.live = false; }
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("asks once for every length of the list and leaves a failed page to the button", async () => {
  const onLoad = vi.fn();
  const render = (count: number, loading = false, busy = false) => act(async () => {
    root.render(<LoadMore count={count} busy={busy} loading={loading} onLoad={onLoad}/>);
  });
  await render(60);
  near.at(-1)!();
  expect(onLoad).toHaveBeenCalledTimes(1);
  await render(60, true);
  await render(60, false, true);
  await render(60);
  near.forEach((run) => run());
  expect(onLoad).toHaveBeenCalledTimes(1);
  host.querySelector("button")!.click();
  expect(onLoad).toHaveBeenCalledTimes(2);
  await render(120);
  near.at(-1)!();
  expect(onLoad).toHaveBeenCalledTimes(3);
});

import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useFolderScroll } from "./use-folder-scroll";

let root: Root;
let host: HTMLDivElement;
let forget: () => void;
let leave: () => void;

interface Props { path: string; loaded?: string; active?: boolean; rows?: number; more?: boolean }

function Listing({ path, loaded = path, active = true, rows, more }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  ({ forget, leave } = useFolderScroll({ path, loadedPath: loaded, active, rows, more, scroller, position: () => scroller.current?.scrollTop ?? 0 }));
  return <div ref={scroller}/>;
}

const show = (props: Props) => act(async () => { root.render(<Listing {...props}/>); });
const pane = () => host.firstElementChild as HTMLDivElement;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await show({ path: "" });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("opens a folder at its top once its listing is there", async () => {
  pane().scrollTop = 700;
  await show({ path: "shows", loaded: "" });
  expect(pane().scrollTop).toBe(700);
  await show({ path: "shows" });
  expect(pane().scrollTop).toBe(0);
});

it("climbs back to where each parent was left", async () => {
  pane().scrollTop = 700;
  await show({ path: "shows" });
  pane().scrollTop = 300;
  await show({ path: "shows/one" });
  expect(pane().scrollTop).toBe(0);
  await show({ path: "shows" });
  expect(pane().scrollTop).toBe(300);
  await show({ path: "" });
  expect(pane().scrollTop).toBe(700);
});

it("starts at the top after the section was reset", async () => {
  pane().scrollTop = 700;
  await show({ path: "shows" });
  forget();
  await show({ path: "" });
  expect(pane().scrollTop).toBe(0);
});

it("leaves the scroller alone while a detail owns it", async () => {
  pane().scrollTop = 700;
  await show({ path: "shows", active: false });
  await show({ path: "shows" });
  expect(pane().scrollTop).toBe(700);
});

/** jsdom has no layout, so the end of a listing is a cap on the offset. */
const capAt = (limit: { value: number }) => {
  let top = pane().scrollTop;
  Object.defineProperty(pane(), "scrollTop", { configurable: true, get: () => top, set: (value: number) => { top = Math.min(value, limit.value); } });
};

it("keeps going until the pages behind a deep offset are loaded", async () => {
  const limit = { value: 9000 };
  capAt(limit);
  pane().scrollTop = 5000;
  await show({ path: "shows", rows: 10 });
  limit.value = 2000;
  await show({ path: "", rows: 60, more: true });
  expect(pane().scrollTop).toBe(2000);
  limit.value = 4000;
  await show({ path: "", rows: 120, more: true });
  expect(pane().scrollTop).toBe(4000);
  limit.value = 6000;
  await show({ path: "", rows: 180, more: true });
  expect(pane().scrollTop).toBe(5000);
  pane().scrollTop = 100;
  await show({ path: "", rows: 240, more: true });
  expect(pane().scrollTop).toBe(100);
});

it("lets go once the viewer scrolls while the pages load", async () => {
  const limit = { value: 9000 };
  capAt(limit);
  pane().scrollTop = 5000;
  await show({ path: "shows", rows: 10 });
  limit.value = 2000;
  await show({ path: "", rows: 60, more: true });
  pane().scrollTop = 1200;
  limit.value = 6000;
  await show({ path: "", rows: 120, more: true });
  expect(pane().scrollTop).toBe(1200);
});

it("remembers where a listing stood before a jump reset it", async () => {
  pane().scrollTop = 700;
  leave();
  pane().scrollTop = 0;
  await show({ path: "shows", active: false });
  await show({ path: "" });
  expect(pane().scrollTop).toBe(700);
});

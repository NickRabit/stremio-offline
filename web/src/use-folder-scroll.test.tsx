import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useFolderScroll } from "./use-folder-scroll";

let root: Root;
let host: HTMLDivElement;
let forget: () => void;

function Listing({ path, loaded = path, active = true }: { path: string; loaded?: string; active?: boolean }) {
  const scroller = useRef<HTMLDivElement>(null);
  ({ forget } = useFolderScroll({ path, loadedPath: loaded, active, scroller, position: () => scroller.current?.scrollTop ?? 0 }));
  return <div ref={scroller}/>;
}

const show = (props: { path: string; loaded?: string; active?: boolean }) => act(async () => { root.render(<Listing {...props}/>); });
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

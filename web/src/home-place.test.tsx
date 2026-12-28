import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useArrival } from "./home-omit";
import { DEVICE_ROW } from "./home-cards";
import { useDeviceLibrary, useHomeWithDevice } from "./use-device-library";
import type { PocketTitle } from "./pocket";

let root: Root;
let host: HTMLDivElement;
const scrolled = vi.fn();
let above = -300;

function Shelf({ drawn }: { drawn: boolean }) {
  const held = useRef<HTMLDivElement>(null);
  useArrival(drawn, held);
  return <>{drawn && <div ref={held} className="shelf"/>}<div className="next"/></>;
}

let home: ReturnType<typeof useHomeWithDevice>;
function Home({ kept }: { kept: PocketTitle[] | null }) {
  home = useHomeWithDevice({}, [{ id: "resume" }, { id: "recent" }], useDeviceLibrary(kept, ""), false);
  return null;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  scrolled.mockReset();
  vi.stubGlobal("scrollBy", scrolled);
  vi.stubGlobal("CSS", { supports: () => false });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return { top: this.className === "next" ? above + 250 : above } as DOMRect;
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  localStorage.clear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(window, "webkit");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Home keeps its place", () => {
  it("moves by the height of a shelf that turns up above the screen", () => {
    above = -300;
    act(() => root.render(<Shelf drawn={false}/>));
    act(() => root.render(<Shelf drawn/>));
    expect(scrolled.mock.calls).toEqual([[0, 250]]);
  });

  it("stays put for a shelf that turns up in view or was there from the start", () => {
    above = 100;
    act(() => root.render(<Shelf drawn={false}/>));
    act(() => root.render(<Shelf drawn/>));
    above = -300;
    act(() => root.render(<Shelf key="again" drawn/>));
    expect(scrolled).not.toHaveBeenCalled();
  });

  it("holds room for the device's row that was there last time, until the app says what it keeps", async () => {
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: {
      stremioOffline: { postMessage: () => undefined }, stremioPocket: { postMessage: async () => ({ status: 404, body: "{}" }) },
    } } });
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
    localStorage.setItem("device-row", "1");
    await act(async () => root.render(<Home kept={null}/>));
    expect(home.order.map(({ id }) => id)).toEqual(["resume", DEVICE_ROW, "recent"]);
    expect(home.rows[DEVICE_ROW]?.status).toBe("loading");
    await act(async () => root.render(<Home kept={[]}/>));
    expect(home.order.map(({ id }) => id)).toEqual(["resume", "recent"]);
    expect(localStorage.getItem("device-row")).toBeNull();
  });
});

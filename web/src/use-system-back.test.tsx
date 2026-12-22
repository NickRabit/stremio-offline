import { act, useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDialogFocus } from "./dialog-focus";
import { useSystemBack } from "./use-system-back";

let host: HTMLDivElement;
let root: Root;
let pushed: ReturnType<typeof vi.spyOn>;
const pause = (ms = 200) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });
/** False once Back would have left the application: there is no entry of ours left to give up. */
const back = async () => {
  const held = inside();
  await act(async () => { history.back(); });
  await pause();
  return held;
};
const inside = () => Boolean((history.state as { inside?: boolean } | null)?.inside);
const tap = async (label: string) => {
  const button = [...host.querySelectorAll("button")].find((node) => node.textContent === label)!;
  await act(async () => { button.click(); });
  await pause();
};

function Window({ busy, onClose }: { busy: boolean; onClose(): void }) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref, () => { if (!busy) onClose(); });
  return <div ref={ref} role="dialog" aria-modal="true" aria-label="Rename"><button>field</button></div>;
}

function Menu({ onClose }: { onClose(): void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });
  return <div role="menu"><button role="menuitem">entry</button></div>;
}

function Shell({ busy = false, signedIn = true, start = "home" }: { busy?: boolean; signedIn?: boolean; start?: string }) {
  const [view, setView] = useState(start);
  const [path, setPath] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState(false);
  useSystemBack({ view, root: start, enabled: signedIn, goRoot: () => { setView(start); setPath([]); } });
  return <div>
    <p id="at">{[view, ...path, open ? "window" : "", menu ? "menu" : ""].filter(Boolean).join("/")}</p>
    <button onClick={() => { setView(start); setPath([]); }}>Home</button>
    <button onClick={() => { setView("library"); setPath([]); }}>Library</button>
    <button onClick={() => { setView("library"); setPath(["disk", "films", "Alien"]); }}>Recent</button>
    <button onClick={() => setPath((names) => [...names, "Alien"])}>Alien</button>
    <button onClick={() => setOpen(true)}>Window</button>
    <button onClick={() => setMenu(true)}>Menu</button>
    {path.length > 0 && <nav><button data-back="" onClick={() => setPath((names) => names.slice(0, -1))}>Up</button></nav>}
    {menu && <Menu onClose={() => setMenu(false)}/>}
    {open && <Window busy={busy} onClose={() => setOpen(false)}/>}
  </div>;
}

const at = () => host.querySelector("#at")!.textContent;
const show = async (props: Parameters<typeof Shell>[0] = {}) => { act(() => root.render(<Shell {...props}/>)); await pause(); };
/** Presses Back until the application would be left, and says what was on screen after each press. */
const walkOut = async () => {
  const seen: (string | null)[] = [];
  while (inside() && seen.length < 12) { await back(); seen.push(at()); }
  return seen;
};

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  history.pushState(null, "");
  pushed = vi.spyOn(history, "pushState");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

describe("useSystemBack", () => {
  it("closes the window, then the title, then the section, one step each", async () => {
    await show();
    await tap("Library");
    await tap("Alien");
    await tap("Window");
    expect(await walkOut()).toEqual(["library/Alien", "library", "home"]);
  });

  it("walks out step by step from a place one tap opened several levels deep", async () => {
    await show();
    await tap("Recent");
    expect(await walkOut()).toEqual(["library/disk/films", "library/disk", "library", "home"]);
  });

  it("walks back through titles of the same name", async () => {
    await show();
    for (let titles = 0; titles < 3; titles++) await tap("Alien");
    expect(await walkOut()).toEqual(["home/Alien/Alien", "home/Alien", "home"]);
  });

  // A browser skips an entry added while nobody touched the page, so Back itself may never add one.
  it("adds one entry for the tap that left the root and none by itself", async () => {
    await show();
    expect(pushed).not.toHaveBeenCalled();
    await tap("Recent");
    await tap("Window");
    await walkOut();
    expect(pushed).toHaveBeenCalledTimes(1);
  });

  it("stays however many times a busy window refuses to close", async () => {
    await show({ busy: true });
    await tap("Window");
    for (let press = 0; press < 3; press++) {
      expect(await back()).toBe(true);
      expect(at()).toBe("home/window");
    }
    await show({ busy: false });
    expect(await walkOut()).toEqual(["home"]);
  });

  it("holds against a second Back pressed before the page settled", async () => {
    await show();
    await tap("Recent");
    await act(async () => { history.back(); await new Promise((done) => setTimeout(done, 25)); });
    expect(inside()).toBe(true);
    await back();
    expect([at(), inside()]).toEqual(["library/disk", true]);
  });

  it("finds its entry again when the browser drops the move back to it", async () => {
    await show();
    await tap("Recent");
    const go = vi.spyOn(history, "go").mockImplementationOnce(() => {});
    await back();
    expect([at(), inside()]).toEqual(["library/disk/films", false]);
    await pause(600);
    expect([inside(), go.mock.calls.length]).toEqual([true, 2]);
    expect(await walkOut()).toEqual(["library/disk", "library", "home"]);
  });

  it("closes an open menu before the page it hangs over, also at the root", async () => {
    await show();
    await tap("Menu");
    expect(await walkOut()).toEqual(["home"]);
    await tap("Alien");
    await tap("Menu");
    expect(await walkOut()).toEqual(["home/Alien", "home"]);
  });

  it("leaves fullscreen before it closes what is under it", async () => {
    await show();
    await tap("Window");
    let full: Element | null = document.body;
    const exit = vi.fn(async () => { full = null; });
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => full });
    Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exit });
    try {
      expect(await walkOut()).toEqual(["home/window", "home"]);
      expect(exit).toHaveBeenCalledTimes(1);
    } finally {
      delete (document as { fullscreenElement?: unknown }).fullscreenElement;
      delete (document as { exitFullscreen?: unknown }).exitFullscreen;
    }
  });

  it("gives the entry back when the page's own controls lead home", async () => {
    await show();
    await tap("Library");
    await tap("Alien");
    await tap("Up");
    expect(inside()).toBe(true);
    await tap("Home");
    expect(inside()).toBe(false);
  });

  it("ignores Forward at the root", async () => {
    await show();
    await tap("Library");
    await back();
    await act(async () => { history.forward(); });
    await pause();
    expect([at(), inside()]).toEqual(["home", false]);
  });

  it("goes back to the section a build without Home starts in", async () => {
    await show({ start: "catalog" });
    await tap("Library");
    expect(await walkOut()).toEqual(["catalog"]);
  });

  it("leaves no entry behind once nobody is signed in", async () => {
    await show();
    await tap("Library");
    await show({ signedIn: false });
    expect(inside()).toBe(false);
  });

  it("does not hold a viewer at Home after a reload further in", async () => {
    history.pushState({ inside: true }, "");
    await show();
    expect([at(), inside()]).toEqual(["home", false]);
  });
});

import { act, useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDialogFocus } from "./dialog-focus";
import { placesOutdated, usePagePlace } from "./page-places";
import { reloadPage, setReloadForTests } from "./app-update";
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
const level = () => (history.state as { inside?: number } | null)?.inside ?? 0;
const forward = async () => { await act(async () => { history.forward(); }); await pause(); };
/** The app's bars lie over the page, so a tap on them reaches it only as this event. */
const press = async (view: string) => {
  await act(async () => { window.dispatchEvent(new CustomEvent("stremio-offline-open", { detail: view })); });
  await pause();
};
const inside = () => level() > 0;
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

function Remembered({ view, path, onShow }: { view: string; path: string[]; onShow(place: { view: string; path: string[] }): void }) {
  usePagePlace("shell", [view, ...path].join("/"), () => ({ view, path }), onShow);
  return null;
}

/** A part that is on the page only in its own section, as the media-server browser is. */
function Late() {
  const [open, setOpen] = useState(false);
  usePagePlace("late", String(open), () => open, setOpen);
  return <button data-back={open ? "" : undefined} onClick={() => setOpen((shown) => !shown)}>{open ? "Late up" : "Late"}</button>;
}

function Shell({ busy = false, signedIn = true, start = "home", counted = true, covered = false, remembers = false, bars = false, moved, account }: {
  busy?: boolean; signedIn?: boolean; start?: string; counted?: boolean; covered?: boolean; remembers?: boolean; bars?: boolean; moved?: string; account?: string;
}) {
  const [view, setView] = useState(start);
  const [path, setPath] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState(false);
  useEffect(() => { if (moved) setView(moved); }, [moved]);
  useEffect(() => {
    if (!bars) return;
    const onOpen = (event: Event) => { setView((event as CustomEvent<string>).detail); setPath([]); };
    window.addEventListener("stremio-offline-open", onOpen);
    return () => window.removeEventListener("stremio-offline-open", onOpen);
  }, [bars]);
  useSystemBack({ view, root: start, enabled: signedIn, account, goRoot: () => { setView(start); setPath([]); } });
  return <div>
    {remembers && <Remembered view={view} path={path} onShow={(place) => { setView(place.view); setPath(place.path); }}/>}
    {remembers && view === "late" && <Late/>}
    <button onClick={() => { setView("late"); setPath([]); }}>Late section</button>
    <button onClick={() => { setView("catalog"); setPath([]); }}>Catalog</button>
    <p id="at">{[view, ...path, open ? "window" : "", menu ? "menu" : ""].filter(Boolean).join("/")}</p>
    <button onClick={() => { setView(start); setPath([]); }}>Home</button>
    <button onClick={() => { setView("library"); setPath([]); }}>Library</button>
    <button onClick={() => { setView("library"); setPath(["disk", "films", "Alien"]); }}>Recent</button>
    <button onClick={() => setPath((names) => [...names, "Alien"])}>Alien</button>
    <button onClick={() => setOpen(true)}>Window</button>
    <button onClick={() => setMenu(true)}>Menu</button>
    {path.length > 0 && <nav data-covered={covered ? "" : undefined} style={covered ? { display: "none" } : undefined}><button data-back={counted ? path.length : ""} onClick={() => setPath((names) => names.slice(0, -1))}>Up</button></nav>}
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

  it("takes a tap on the app's own bars for a tap on the page", async () => {
    await show({ bars: true });
    await press("library");
    expect(level()).toBe(1);
    await tap("Alien");
    await press("catalog");
    expect(at()).toBe("catalog");
    expect(await walkOut()).toEqual(["home"]);
  });

  it("remembers the page the app's bars led away from", async () => {
    await show({ bars: true, remembers: true });
    await press("library");
    await back();
    expect(at()).toBe("home");
    await forward();
    expect(at()).toBe("library");
  });

  it("adds no entry for a place the page opened by itself", async () => {
    await show();
    await show({ start: "home", moved: "library" });
    expect(at()).toBe("library");
    expect(level()).toBe(0);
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

  // Safari shows the picture of the entry a swipe leads to, so each page needs its own.
  it("keeps an entry for every level a tap goes down and stands on the one that matches", async () => {
    await show();
    const seen = [level()];
    for (const label of ["Library", "Alien", "Alien", "Window"]) { await tap(label); seen.push(level()); }
    expect(seen).toEqual([0, 1, 2, 3, 4]);
    const go = vi.spyOn(history, "go");
    for (const left of [3, 2, 1, 0]) { await back(); expect(level()).toBe(left); }
    // The browser is where it should be after every press, so nothing moves under the swipe.
    expect(go).not.toHaveBeenCalled();
  });

  it("gives up as many entries as the page's own controls close", async () => {
    await show();
    await tap("Recent");
    expect(level()).toBe(4);
    await tap("Up");
    expect(level()).toBe(3);
    await tap("Library");
    expect(level()).toBe(1);
    await tap("Alien");
    expect(level()).toBe(2);
    expect(await walkOut()).toEqual(["library", "home"]);
  });

  it("still takes one step at a time where a page does not say how deep it is", async () => {
    await show({ counted: false });
    await tap("Recent");
    expect(level()).toBe(2);
    expect(await walkOut()).toEqual(["library/disk/films", "library/disk", "library", "home"]);
  });

  it("counts the steps of a page that another one covers", async () => {
    vi.mocked(HTMLElement.prototype.getClientRects).mockImplementation(function (this: HTMLElement) {
      return (this.closest('nav[style*="none"]') ? [] : [{}]) as unknown as DOMRectList;
    });
    await show();
    await tap("Recent");
    await show({ covered: true });
    expect(level()).toBe(4);
  });

  // A browser skips an entry added while nobody touched the page, so Back itself may never add one.
  it("adds entries for taps and none by itself", async () => {
    await show();
    expect(pushed).not.toHaveBeenCalled();
    await tap("Recent");
    await tap("Window");
    const added = pushed.mock.calls.length;
    await walkOut();
    expect(pushed).toHaveBeenCalledTimes(added);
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
    await show({ counted: false });
    await tap("Recent");
    await act(async () => { history.back(); await new Promise((done) => setTimeout(done, 25)); });
    expect(inside()).toBe(true);
    await back();
    expect([at(), inside()]).toEqual(["library/disk", true]);
  });

  it("finds its entry again when the browser drops the move back to it", async () => {
    await show({ counted: false });
    await tap("Recent");
    const go = vi.spyOn(history, "go").mockImplementationOnce(() => {});
    await back();
    expect([at(), level()]).toEqual(["library/disk/films", 1]);
    await pause(600);
    expect([level(), go.mock.calls.length]).toEqual([2, 2]);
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

  it("walks forward again through everything Back closed", async () => {
    await show({ remembers: true });
    await tap("Library"); await tap("Alien"); await tap("Alien");
    expect(await walkOut()).toEqual(["library/Alien", "library", "home"]);
    const seen = [];
    for (let step = 1; step <= 3; step++) { await forward(); seen.push([at(), level()]); }
    expect(seen).toEqual([["library", 1], ["library/Alien", 2], ["library/Alien/Alien", 3]]);
    expect(await walkOut()).toEqual(["library/Alien", "library", "home"]);
  });

  it("goes forward to what the page's own controls closed", async () => {
    await show({ remembers: true });
    await tap("Library"); await tap("Alien"); await tap("Up");
    await forward();
    expect([at(), level()]).toEqual(["library/Alien", 2]);
    await tap("Home");
    await act(async () => { history.go(2); });
    await pause();
    expect([at(), level()]).toEqual(["library/Alien", 2]);
  });

  it("goes nowhere from a section the levels ahead do not belong to", async () => {
    await show({ remembers: true });
    await tap("Library"); await tap("Alien"); await tap("Up"); await tap("Catalog");
    await forward();
    expect([at(), level()]).toEqual(["catalog", 1]);
  });

  it("forgets what lay ahead once something else is opened", async () => {
    await show({ remembers: true });
    await tap("Library"); await tap("Alien"); await back(); await back();
    await tap("Catalog");
    await forward();
    expect([at(), level()]).toEqual(["catalog", 1]);
  });

  it("does not open a window or a menu again", async () => {
    await show({ remembers: true });
    await tap("Library"); await tap("Window"); await back();
    await forward();
    expect([at(), level()]).toEqual(["library", 1]);
  });

  it("brings back a part that first has to appear", async () => {
    await show({ remembers: true });
    await tap("Late section"); await tap("Late");
    await back(); await back();
    await forward(); await forward();
    expect([at(), level(), host.textContent!.includes("Late up")]).toEqual(["late", 2, true]);
  });

  it("does not return to what may have been deleted", async () => {
    await show({ remembers: true });
    await tap("Library"); await tap("Alien"); await back();
    placesOutdated();
    await forward();
    expect([at(), level()]).toEqual(["library", 1]);
  });

  it("never shows one account what another left", async () => {
    await show({ remembers: true, account: "one" });
    await tap("Library"); await back();
    await show({ remembers: true, account: "two" });
    await forward();
    expect([at(), inside()]).toEqual(["home", false]);
  });

  it("goes back to the section a build without Home starts in", async () => {
    await show({ start: "catalog" });
    await tap("Library");
    expect(await walkOut()).toEqual(["catalog"]);
  });

  // A browser drops a reload under way for a step through the history.
  it("takes no step of its own while the page is being loaded again", async () => {
    await act(async () => { root.render(<Shell/>); });
    await tap("Menu");
    const held = level();
    const go = vi.spyOn(history, "go");
    setReloadForTests(() => undefined);
    try {
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        reloadPage();
      });
      await pause(700);
    } finally { setReloadForTests(null); }
    expect(host.querySelector("[role='menu']")).toBeNull();
    expect(held).toBe(1);
    expect(go).not.toHaveBeenCalled();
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

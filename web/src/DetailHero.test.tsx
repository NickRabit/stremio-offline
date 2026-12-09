import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DetailBackdrop, DetailDescription, DetailHero, useBackdrop } from "./DetailHero";
import { setLocale } from "./i18n";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (node: ReactNode) => act(() => root.render(<>{node}</>));

describe("DetailHero", () => {
  it("renders the shared hero, flags a gallery and keeps the modifier and backdrop", () => {
    render(<DetailHero className="series-hero" background="/backdrop.jpg" copy={<h2>Title</h2>}/>);
    const hero = host.querySelector<HTMLElement>(".hero")!;
    expect(hero.classList.contains("series-hero")).toBe(true);
    expect(hero.classList.contains("has-gallery")).toBe(false);
    expect(hero.querySelector(".detail-copy h2")!.textContent).toBe("Title");
    expect(hero.style.backgroundImage).toContain("/backdrop.jpg");
    render(<DetailHero copy={<h2>Title</h2>} gallery={<div className="gallery-open"/>}/>);
    expect(host.querySelector(".hero.has-gallery .gallery-open")).not.toBeNull();
  });
});

describe("DetailDescription", () => {
  it("falls back to the catalogue's words and shows its skeleton while loading", () => {
    render(<DetailDescription identityKey="m1"/>);
    expect(host.querySelector(".description-preview")!.textContent).toBe("No description.");
    render(<DetailDescription identityKey="m1" loading skeleton={<span className="skeleton-line"/>}/>);
    expect(host.querySelector(".catalog-description")!.getAttribute("aria-busy")).toBe("true");
    expect(host.querySelector(".description-preview .skeleton-line")).not.toBeNull();
  });
});

describe("useBackdrop", () => {
  const pending = new Map<string, { onload: (() => void) | null; onerror: (() => void) | null }>();
  beforeEach(() => {
    pending.clear();
    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(url: string) { pending.set(url, this); }
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  const Probe = ({ list, identity }: { list: Array<string | undefined>; identity: string }) =>
    <i data-url={useBackdrop(list, identity) ?? ""}/>;
  const shown = () => host.querySelector("i")!.getAttribute("data-url");
  const load = (url: string) => act(() => { pending.get(url)!.onload?.(); });

  it("keeps the picture on screen until a better one has loaded, and never trades it for a poorer one", () => {
    render(<Probe list={["/poster.jpg"]} identity="show"/>);
    expect(shown()).toBe("/poster.jpg");
    load("/poster.jpg");
    // The catalogue's backdrop arrives: the poster stays until the backdrop is in.
    render(<Probe list={["/backdrop.jpg", "/poster.jpg"]} identity="show"/>);
    expect(shown()).toBe("/poster.jpg");
    load("/backdrop.jpg");
    expect(shown()).toBe("/backdrop.jpg");
    // Another episode of the same show offers only its poster: the backdrop stays.
    render(<Probe list={["/episode.jpg"]} identity="show"/>);
    expect(shown()).toBe("/backdrop.jpg");
    // A moment with no candidates at all (the next episode's metadata on its way) keeps it too.
    render(<Probe list={[]} identity="show"/>);
    expect(shown()).toBe("/backdrop.jpg");
  });

  it("starts a show drawn again on the picture it last showed", () => {
    render(<Probe list={["/b.jpg", "/p.jpg"]} identity="again"/>);
    load("/b.jpg");
    pending.clear();
    act(() => root.unmount());
    root = createRoot(host);
    render(<Probe list={["/p.jpg"]} identity="again"/>);
    expect(shown()).toBe("/b.jpg");
    // The poorer poster is not even read while the remembered backdrop holds.
    expect(pending.has("/p.jpg")).toBe(false);
    render(<Probe list={["/b.jpg", "/p.jpg"]} identity="again"/>);
    expect(shown()).toBe("/b.jpg");
  });

  it("starts another title afresh", () => {
    render(<Probe list={["/one.jpg"]} identity="one"/>);
    load("/one.jpg");
    render(<Probe list={["/two.jpg"]} identity="two"/>);
    expect(shown()).toBe("/two.jpg");
  });
});

describe("DetailBackdrop", () => {
  const layers = () => [...host.querySelectorAll<HTMLElement>(".detail-backdrop>i")];
  it("draws the picture it opens with at once and crossfades a new one over it", () => {
    render(<DetailBackdrop url="/a.jpg"/>);
    expect(layers()).toHaveLength(1);
    expect(layers()[0]!.className).toBe("");
    render(<DetailBackdrop url="/b.jpg"/>);
    // The old picture stays underneath while the new one fades in, so nothing blinks.
    expect(layers().map((layer) => layer.style.backgroundImage.includes("/a.jpg"))).toEqual([true, false]);
    expect(layers()[1]!.className).toBe("entering");
    act(() => { for (const name of ["animationend", "webkitAnimationEnd"]) layers()[1]?.dispatchEvent(new Event(name, { bubbles: true })); });
    expect(layers()).toHaveLength(1);
    expect(layers()[0]!.style.backgroundImage).toContain("/b.jpg");
  });
});


import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { CatalogTile, progressByTile, type CatalogTileActions } from "./CatalogTile";
import { setLocale } from "./i18n";
import type { Meta, ProgressEntry } from "./types";

const drawn = vi.hoisted(() => vi.fn());
vi.mock("./TileArt", () => ({ TileArt: () => { drawn(); return null; } }));

const entry = (key: string, over: Partial<ProgressEntry> = {}): ProgressEntry =>
  ({ key, position: 30, duration: 60, title: key, updatedAt: "2026-01-01T00:00:00.000Z", ...over });
const film: Meta = { type: "movie", id: "tt1", name: "Film" };
const actions = (): CatalogTileActions => ({ open: vi.fn(), menu: vi.fn(), favorite: vi.fn(), forget: vi.fn() });

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  drawn.mockClear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("progressByTile", () => {
  it("finds a film by its key and a series by its own id, the first entry winning", () => {
    const newer = entry("series:tt2:2:1", { series: { id: "tt2", name: "Show", season: 2, episode: 1 } });
    const older = entry("series:tt2:1:1", { series: { id: "tt2", name: "Show", season: 1, episode: 1 } });
    const found = progressByTile([newer, older, entry("movie:tt1"), entry("series:tt9")]);
    expect(found.get("series:tt2")).toBe(newer);
    expect(found.get("movie:tt1")?.key).toBe("movie:tt1");
    expect(found.has("series:tt9")).toBe(false);
  });
});

describe("CatalogTile", () => {
  const tile = (over: Partial<Parameters<typeof CatalogTile>[0]>, own: CatalogTileActions) =>
    <CatalogTile item={film} shape="poster" metadata="2024" favorite={false} selected={false} menuOpen={false} actions={own} {...over}/>;

  it("is not drawn again while nothing about it changed", () => {
    const own = actions();
    act(() => root.render(tile({}, own)));
    act(() => root.render(tile({}, own)));
    expect(drawn).toHaveBeenCalledTimes(1);
    act(() => root.render(tile({ favorite: true }, own)));
    expect(drawn).toHaveBeenCalledTimes(2);
  });

  it("opens the title, its menu, and acts from the menu without opening the title", () => {
    const own = actions();
    const progress = entry("movie:tt1");
    act(() => root.render(tile({ progress }, own)));
    expect(host.querySelector<HTMLElement>(".resume-bar i")!.style.width).toBe("50%");
    act(() => host.querySelector<HTMLButtonElement>(".poster-card")!.click());
    expect(own.open).toHaveBeenCalledWith(film);
    act(() => host.querySelector<HTMLElement>(".browse-menu")!.click());
    expect(own.menu).toHaveBeenLastCalledWith("movie:tt1");
    act(() => root.render(tile({ progress, menuOpen: true }, own)));
    const [favorite, forget] = host.querySelectorAll<HTMLButtonElement>(".browse-actions button");
    act(() => favorite!.click());
    act(() => forget!.click());
    expect(own.favorite).toHaveBeenCalledWith(film);
    expect(own.forget).toHaveBeenCalledWith(progress);
    expect(own.open).toHaveBeenCalledTimes(1);
  });

  it("follows a change of language while its menu is open", () => {
    act(() => root.render(tile({ menuOpen: true }, actions())));
    const label = () => host.querySelector(".browse-actions button")!.textContent;
    const english = label();
    act(() => setLocale("cs"));
    expect(label()).not.toBe(english);
  });
});

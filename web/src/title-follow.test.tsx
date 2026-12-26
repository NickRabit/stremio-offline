// @vitest-environment jsdom
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChildModeProvider } from "./child-mode";
import { setLocale } from "./i18n";
import { LocalLibraryDetail } from "./LocalLibraryDetail";
import { FollowChip, followKey, TitleFollows, type FollowTitle } from "./title-follow";
import { clearTitleEnrichment } from "./title-enrichment";
import { clearTitleExtras } from "./title-extras";
import type { FollowView } from "./types";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const follow = (over: Partial<FollowView> = {}) => ({ id: "f1", type: "series", metaId: "tt7", name: "Show", enabled: true, ...over }) as FollowView;

let root: Root;
let host: HTMLDivElement;
let asked: string[];
let byMeta: () => Response | Promise<Response>;
let bound: { type: string; id: string; name: string } | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  clearTitleEnrichment();
  clearTitleExtras();
  asked = [];
  byMeta = () => json({ follow: null });
  bound = { type: "series", id: "tt7", name: "Show" };
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input), "http://localhost");
    if (pathname.startsWith("/api/follows/by-meta/")) { asked.push(decodeURIComponent(pathname)); return Promise.resolve(byMeta()); }
    if (pathname === "/api/library/source") return Promise.resolve(json({ sourceId: "exact", kind: "library", playable: true, behaviorHints: { filename: "S01E02.mkv" } }));
    if (pathname === "/api/library/identity") return Promise.resolve(json({
      path: "Show/S01E02.mkv", key: "Show", kind: "series", file: true, label: "S01E02.mkv", parsed: { title: "Show", query: "Show" },
      match: bound ? "matched" : "unmatched", ...(bound ? { bound } : {}),
    }));
    if (pathname.startsWith("/api/local-streams/")) return Promise.resolve(json([]));
    if (pathname.endsWith("/ratings")) return Promise.resolve(json({ episodes: [], seasonAirDates: [], episodeNumbers: [] }));
    if (pathname.startsWith("/api/meta/")) return Promise.resolve(json({ id: "tt7", type: "series", name: "Show", poster: "/show.jpg", videos: [{ id: "tt7:1:1", season: 1, episode: 1 }] }));
    return Promise.resolve(json({}, 404));
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const start = vi.fn<(title: FollowTitle) => void>();
const manage = vi.fn<(title: FollowTitle) => void>();
beforeEach(() => { start.mockClear(); manage.mockClear(); });

function Follows({ children }: { children: ReactNode }) {
  const [known, setKnown] = useState<Record<string, FollowView | null>>({});
  return <TitleFollows.Provider value={{ known, start, manage, learn: (title, value) => setKnown((current) => ({ ...current, [followKey(title)]: value })) }}>{children}</TitleFollows.Provider>;
}
const mount = async (node: ReactNode, mode = { child: false, catalogue: true }) => {
  await act(async () => { root.render(<ChildModeProvider {...mode}><Follows>{node}</Follows></ChildModeProvider>); });
  await flush();
  await flush();
};
const chip = () => host.querySelector<HTMLButtonElement>(".follow-chip");
const show: FollowTitle = { type: "series", id: "tt7", name: "Show" };
const libraryEpisode = <LocalLibraryDetail
  item={{ kind: "file", path: "Show/S01E02.mkv", label: "S01E02.mkv", season: 1, episode: 2, size: 1, modified: "2026-01-01", match: "matched", poster: "/frame.jpg" }}
  episodes={<div/>} seriesKey="Show" favorite={false} onPlay={vi.fn()} onToggleFavorite={vi.fn()} onResetProgress={vi.fn()} uiLanguage="en" secureMode onTrailer={vi.fn()}/>;

describe("FollowChip", () => {
  it("offers a series and hands it over to be followed", async () => {
    await mount(<FollowChip title={show}/>);
    expect(asked).toEqual(["/api/follows/by-meta/series/tt7"]);
    expect(chip()!.textContent).toBe("Follow");
    act(() => chip()!.click());
    expect(start).toHaveBeenCalledWith(show);
  });

  it("says a followed title is followed and opens its settings", async () => {
    byMeta = () => json({ follow: follow({ autoDownload: {} as FollowView["autoDownload"] }) });
    await mount(<FollowChip title={show}/>);
    expect(chip()!.getAttribute("aria-label")).toBe("Following");
    expect(host.querySelector(".follow-chip-download")).not.toBeNull();
    act(() => chip()!.click());
    expect(manage).toHaveBeenCalledWith(show);
    expect(start).not.toHaveBeenCalled();
  });

  it("does not offer a film by itself, but still shows one that is followed", async () => {
    await mount(<FollowChip title={{ type: "movie", id: "tt1", name: "Film" }}/>);
    expect(chip()).toBeNull();
    byMeta = () => json({ follow: follow({ type: "movie", metaId: "tt2" }) });
    await mount(<FollowChip title={{ type: "movie", id: "tt2", name: "Film" }}/>);
    expect(chip()!.classList.contains("on")).toBe(true);
  });

  it("drops a late answer about a title that is gone", async () => {
    let answer: (value: Response) => void = () => undefined;
    byMeta = () => new Promise<Response>((done) => { answer = done; });
    await mount(<FollowChip title={show}/>);
    byMeta = () => json({ follow: null });
    await mount(<FollowChip title={{ ...show, id: "tt8" }}/>);
    await act(async () => { answer(json({ follow: follow() })); });
    await flush();
    expect(chip()!.classList.contains("on")).toBe(false);
  });

  it("keeps offering when the lookup fails", async () => {
    byMeta = () => json({}, 500);
    await mount(<FollowChip title={show}/>);
    expect(chip()!.textContent).toBe("Follow");
  });

  it("neither asks nor draws anything for a child without the catalogue", async () => {
    await mount(<FollowChip title={show}/>, { child: true, catalogue: false });
    expect(asked).toEqual([]);
    expect(chip()).toBeNull();
  });
});

describe("following from a library detail", () => {
  it("offers the show an episode file belongs to, with the show's poster and episodes", async () => {
    await mount(libraryEpisode);
    act(() => chip()!.click());
    expect(start).toHaveBeenCalledWith({ type: "series", id: "tt7", name: "Show", poster: "/show.jpg", videos: [{ id: "tt7:1:1", season: 1, episode: 1 }] });
  });

  it("offers nothing for a file no title is known for", async () => {
    bound = undefined;
    // Another folder: the one above is remembered as the show it was bound to.
    await mount(<LocalLibraryDetail item={{ kind: "file", path: "Loose/clip.mkv", label: "clip.mkv", season: null, episode: null, size: 1, modified: "2026-01-01", match: "unmatched" }}
      favorite={false} onPlay={vi.fn()} onToggleFavorite={vi.fn()} onResetProgress={vi.fn()} uiLanguage="en" secureMode onTrailer={vi.fn()}/>);
    expect(asked).toEqual([]);
    expect(chip()).toBeNull();
  });
});

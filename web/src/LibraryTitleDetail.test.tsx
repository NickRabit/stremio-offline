import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DetailRatings } from "./detail-copy";
import { LibraryTitleDetail, type LibraryTitleDetailProps } from "./LibraryTitleDetail";
import type { TitleActions } from "./title-actions";
import { TitleChips } from "./TitleChips";
import type { LibrarySourceGroup } from "./library-sources";
import type { GalleryImage } from "./gallery-images";
import { sourceIdentity } from "./library-detail-sources";
import { setLocale } from "./i18n";
import { listenToPocket } from "./pocket";
import type { Inspection, MediaServerProvider, SourceProfile, Stream, TitleStatusAnswer, Track } from "./types";

const poster = (url: string): GalleryImage => ({ url, label: "Poster", shape: "poster", kind: "poster" });
const still = (url: string): GalleryImage => ({ url, label: "Still 1", shape: "wide", kind: "still" });

const remote = (id: string, name: string, bytes?: number): Stream => ({
  sourceId: id, kind: "remote", playable: true, name, provider: "jellyfin",
  remoteItem: { libraryId: "l", itemId: "i", mediaSourceId: id, progressKey: "k" },
  behaviorHints: bytes === undefined ? undefined : { videoSize: bytes },
});

/** The identity a detail names a version by, so a saved position can be attached to the right one. */
const key = (mediaSourceId: string) => sourceIdentity(remote(mediaSourceId, "version"));

/** A supplementary addon row: no remote identity at all, only its own addon and source id. */
const addon = (id: string, name: string, size?: number): Stream => ({
  sourceId: id, kind: "remote", playable: true, name, addonKey: "torrentio", addonName: "Torrentio",
  ...(size === undefined ? {} : { behaviorHints: { videoSize: size } }),
});

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

/** A detail's own actions: none unless the test hands one over. */
const withActions = (over: Partial<TitleActions> = {}): TitleActions =>
  ({ favorite: "not-offered", list: "not-offered", rating: "not-offered", status: "not-offered", ...over });
const favorite = (toggle = vi.fn(), on = false) => ({ on, toggle });

const render = (over: Partial<LibraryTitleDetailProps> = {}) => {
  const onPlay = vi.fn();
  const props: LibraryTitleDetailProps = { identityKey: "t1", title: "One", actions: withActions(), sources: [remote("s1", "1080p", 2_000_000_000)], onPlay, ...over };
  act(() => root.render(<LibraryTitleDetail {...props}/>));
  return { onPlay, props };
};
const rerender = (over: Partial<LibraryTitleDetailProps>) => {
  const onPlay = vi.fn();
  act(() => root.render(<LibraryTitleDetail identityKey="t1" title="One" actions={withActions()} sources={null} onPlay={onPlay} {...over}/>));
  return onPlay;
};
const click = (element: Element | null) => act(() => { (element as HTMLElement).click(); });
const playButton = () => host.querySelector<HTMLButtonElement>(".library-detail-play button.primary")!;
const pickerRows = () => [...document.querySelectorAll<HTMLButtonElement>(".library-source-card .remote-streams button")];
const chosenRow = () => pickerRows().find((row) => row.getAttribute("aria-pressed") === "true");
const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const clickAsync = async (element: Element | null) => { await act(async () => { (element as HTMLElement).click(); }); await flush(); };
const saved = () => host.querySelector(".library-detail-progress");
const savedText = () => host.querySelector(".library-detail-progress span")!.textContent;
const clearButton = () => host.querySelector<HTMLButtonElement>('.library-detail-progress button[aria-label="Forget progress"]');
const startOverButton = () => host.querySelector<HTMLButtonElement>('.library-detail-actions button[aria-label="Play from the start"]');
const favoriteButton = () => host.querySelector<HTMLButtonElement>(".detail-secondary button.watch-star");
const lowerActions = () => host.querySelector(".library-detail-actions")!;
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

describe("LibraryTitleDetail sources", () => {
  it("plays the single source with no picker arrow", () => {
    const { onPlay } = render();
    expect(host.querySelector(".split-button-toggle")).toBeNull();
    expect(playButton().disabled).toBe(false);
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "s1" }));
  });

  it("defaults a multi-version title to the largest and lets another be chosen", () => {
    const sources = [remote("s1", "720p", 800_000_000), remote("s2", "1080p", 3_000_000_000), remote("s3", "Small", 10)];
    render({ sources });
    click(host.querySelector<HTMLButtonElement>(".split-button-toggle"));
    const rows = pickerRows();
    expect(rows).toHaveLength(3);
    expect(chosenRow()!.textContent).toContain("1080p");
    click(rows[2]!);
    expect(document.querySelector(".library-source-card")).toBeNull();
    // The picker is the one place a version is named; reopening it shows which one plays.
    click(host.querySelector<HTMLButtonElement>(".split-button-toggle"));
    expect(chosenRow()!.textContent).toContain("Small");
  });

  it("defaults to the smallest version when the order is smallest first", () => {
    const sources = [remote("s1", "720p", 800_000_000), remote("s2", "1080p", 3_000_000_000), remote("s3", "Small", 10)];
    const { onPlay } = render({ sources, defaultSort: "size-asc" });
    click(playButton());
    expect(onPlay.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ sourceId: "s3" }));
  });

  it("reports whether the selected version came from an explicit pick", async () => {
    const onSourceChange = vi.fn();
    render({ sources: [remote("s1", "720p", 800_000_000), remote("s2", "1080p", 3_000_000_000)], onSourceChange });
    await flush();
    expect(onSourceChange).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId: "s2" }), false);
    click(host.querySelector<HTMLButtonElement>(".split-button-toggle"));
    click(pickerRows()[0]!);
    expect(onSourceChange).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId: "s2" }), true);
  });

  it("keeps an explicit choice across a refresh of the same title and resets for a new one", () => {
    const sources = [remote("s1", "1080p", 3_000_000_000), remote("s2", "720p", 1)];
    render({ sources });
    click(host.querySelector<HTMLButtonElement>(".split-button-toggle"));
    click(pickerRows()[1]!);
    // A refresh hands brand-new objects but the same identities.
    rerender({ sources: [remote("s1", "1080p", 3_000_000_000), remote("s2", "720p", 1)] });
    click(host.querySelector<HTMLButtonElement>(".split-button-toggle"));
    expect(chosenRow()!.textContent).toContain("720p");
    // Another title opens over this one, so the picker closes with it before the arrow reopens it.
    rerender({ identityKey: "t2", sources: [remote("s1", "1080p", 3_000_000_000), remote("s2", "720p", 1)] });
    click(host.querySelector<HTMLButtonElement>(".split-button-toggle"));
    expect(chosenRow()!.textContent).toContain("1080p");
  });

  it("disables Play while loading and shows the status", () => {
    render({ sources: null });
    expect(playButton().disabled).toBe(true);
    // The status sits where the chosen source's row will be, so the actions never move.
    expect(host.querySelector(".library-detail-source.detail-skeleton[role=status]")).not.toBeNull();
    expect(host.querySelector(".library-title-detail .loading")).toBeNull();
  });

  it("holds the source's rows below the actions, in their shape, until the sources land", () => {
    render({ sources: null, onDownloadToDevice: vi.fn(), actions: withActions({ favorite: favorite() }) });
    const skeleton = host.querySelector(".detail-tech-skeleton[role=status]")!;
    expect(skeleton).not.toBeNull();
    // After the actions, exactly where the chosen source's rows will be drawn.
    const actions = host.querySelector(".library-detail-actions")!;
    expect(actions.compareDocumentPosition(skeleton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([...skeleton.querySelectorAll("dt")].map((dt) => dt.textContent)).toEqual(["Source", "Video", "Audio", "Subtitles", "File"]);
    // The device action waits disabled, so the row does not gain a button when the sources arrive.
    const device = host.querySelector<HTMLButtonElement>(".detail-secondary button[aria-label='Loading…']");
    expect(device?.disabled).toBe(true);
    rerender({ sources: [remote("s1", "1080p", 2_000_000_000)], onDownloadToDevice: vi.fn(), actions: withActions({ favorite: favorite() }) });
    expect(host.querySelector(".detail-tech-skeleton")).toBeNull();
    expect(host.querySelector(".detail-tech")).not.toBeNull();
  });

  it("shows the lines under the title together, after one stand-in, and a pending trailer disabled", () => {
    const lines = { facts: "2026 · Drama", originalLine: <p className="original">Original</p>, ratings: <div className="detail-ratings">IMDb 7</div>,
      description: "A quiet film.", people: [{ name: "Ada", role: "director" as const }] };
    render({ ...lines, copyPending: true, trailerPending: true });
    expect(host.querySelector(".detail-copy-skeleton")).not.toBeNull();
    expect(host.querySelector(".detail-crew-skeleton")).not.toBeNull();
    expect(host.querySelector(".library-detail-synopsis.detail-skeleton")).not.toBeNull();
    expect(host.querySelector(".original")).toBeNull();
    expect(host.querySelector(".detail-ratings")).toBeNull();
    expect(host.querySelector(".hero")!.textContent).not.toContain("2026 · Drama");
    const trailer = [...host.querySelectorAll<HTMLButtonElement>(".detail-secondary button")].find((button) => button.textContent === "Trailer");
    expect(trailer?.disabled).toBe(true);
    render({ ...lines, copyPending: false, trailerPending: false });
    expect(host.querySelector(".detail-copy-skeleton")).toBeNull();
    expect(host.querySelector(".original")!.textContent).toBe("Original");
    expect(host.querySelector(".hero")!.textContent).toContain("2026 · Drama");
    expect(host.querySelector(".library-detail-synopsis")!.textContent).toBe("A quiet film.");
  });

  it("holds a known saved position's row and its from-start action until the position is confirmed", () => {
    render({ sources: null, progressPending: true });
    expect(host.querySelector(".library-detail-progress.detail-skeleton")).not.toBeNull();
    const fromStart = [...host.querySelectorAll<HTMLButtonElement>(".detail-secondary button")].find((button) => button.textContent === "From start");
    expect(fromStart?.disabled).toBe(true);
    render({ progressPending: false });
    expect(host.querySelector(".library-detail-progress.detail-skeleton")).toBeNull();
  });

  it("keeps the synopsis in place while the metadata is still on its way", () => {
    render({ sources: null, descriptionLoading: true });
    expect(host.querySelector(".library-detail-synopsis.detail-skeleton")).not.toBeNull();
    render({ sources: null, descriptionLoading: true, description: "A quiet film." });
    expect(host.querySelector(".library-detail-synopsis")!.textContent).toBe("A quiet film.");
  });

  it("shows a failed read with its retry and an empty list as no playable version", () => {
    const onRetry = vi.fn();
    render({ sources: [], sourceError: "boom", onRetry });
    expect(host.querySelector(".remote-error")!.textContent).toContain("boom");
    expect(playButton().disabled).toBe(true);
    click(host.querySelector(".remote-error button"));
    expect(onRetry).toHaveBeenCalled();
    rerender({ sources: [] });
    expect(host.querySelector(".library-title-detail")!.textContent).toContain("No playable version");
    expect(playButton().disabled).toBe(true);
  });

  it("drops an explicit version when it becomes unplayable", () => {
    const sources = [remote("s1", "Large", 30), remote("s2", "Small", 1)];
    render({ sources });
    click(host.querySelector(".split-button-toggle"));
    click(pickerRows()[1]!);
    const onPlay = rerender({ sources: [sources[0]!, { ...sources[1]!, playable: false }] });
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "s1" }));
  });

  it("shows the shared hero, the gallery in its own corner and the whole synopsis", () => {
    render({ gallery: [poster("/poster.jpg"), still("/still.jpg")], onGallery: vi.fn(), description: "A quiet film." });
    expect(host.querySelector(".hero.library-detail-hero")).not.toBeNull();
    const corner = host.querySelector<HTMLButtonElement>(".gallery-open")!;
    expect(corner.querySelector("img")?.getAttribute("src")).toBe("/poster.jpg");
    expect(corner.textContent).toContain("2 stills");
    expect(host.querySelector(".library-detail-synopsis")!.textContent).toBe("A quiet film.");
    // No disclosure and no clamp: the full text is simply read.
    expect(host.querySelector(".library-title-detail details")).toBeNull();
  });

  it("opens the one gallery overlay with the pictures it was given", () => {
    const onGallery = vi.fn();
    const images = [poster("/poster.jpg"), still("/still.jpg")];
    render({ gallery: images, onGallery });
    click(host.querySelector(".gallery-open"));
    expect(onGallery).toHaveBeenCalledWith(images, undefined);
  });

  it("shows a portrait gallery beside the title and opens it from either poster", () => {
    const onGallery = vi.fn();
    const images = [poster("/poster.jpg"), still("/still.jpg")];
    render({ gallery: images, onGallery });

    expect(host.querySelector(".library-title-detail")!.classList.contains("has-poster")).toBe(true);
    const column = host.querySelector<HTMLButtonElement>(".detail-poster")!;
    const heading = host.querySelector<HTMLButtonElement>(".detail-heading-poster")!;
    expect(column.querySelector("img")!.getAttribute("src")).toBe("/poster.jpg");
    expect(heading.querySelector("img")!.getAttribute("src")).toBe("/poster.jpg");
    click(column);
    expect(onGallery).toHaveBeenCalledTimes(1);
    expect(onGallery).toHaveBeenLastCalledWith(images, undefined);
    onGallery.mockClear();
    click(heading);
    expect(onGallery).toHaveBeenCalledTimes(1);
    expect(onGallery).toHaveBeenLastCalledWith(images, undefined);
  });

  it("puts portrait chips in their own row above the poster and title grid, and playback below it", () => {
    render({
      gallery: [poster("/poster.jpg"), still("/still.jpg")],
      onGallery: vi.fn(),
      chips: <span className="test-chip">Series</span>,
    });

    const top = host.querySelector(".detail-top")!;
    const chips = top.querySelector(":scope > .detail-chips");
    expect(chips).not.toBeNull();
    expect(chips!.querySelector(".library-detail-chips .test-chip")!.textContent).toBe("Series");
    const grid = top.querySelector(":scope > .detail-top-grid")!;
    // The poster comes first, left of the title, so focus meets it in the order it is seen.
    expect([...grid.children].map((child) => child.className)).toEqual(["detail-poster", "detail-main"]);
    const heading = host.querySelector(".detail-heading")!;
    expect([...heading.children].map((child) => child.className)).toEqual(["detail-heading-poster", "detail-heading-text"]);
    const actions = top.querySelector(":scope > .library-detail-actions");
    expect(actions).not.toBeNull();
    expect(grid.compareDocumentPosition(actions!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(host.querySelectorAll(".library-detail-chips")).toHaveLength(1);
    expect(grid.querySelector(".detail-chips")).toBeNull();
  });

  it("keeps the rating row after the heading text, right of the poster", () => {
    render({
      gallery: [poster("/poster.jpg")],
      onGallery: vi.fn(),
      ratings: <DetailRatings imdb="8.2" tmdb={7.4} rottenTomatoes={57} metacritic={59} letterboxd={4}
        sites={[{ site: "csfd", url: "https://www.csfd.cz/film/1/" }]}/>,
    });

    const heading = host.querySelector(".detail-heading")!;
    expect([...heading.children].map((child) => child.className)).toEqual([
      "detail-heading-poster", "detail-heading-text", "detail-ratings",
    ]);
    expect(heading.querySelectorAll(".detail-ratings")).toHaveLength(1);
    expect(heading.querySelectorAll(".detail-ratings > .detail-rate")).toHaveLength(6);
  });

  it("keeps the corner gallery and no poster column when the first picture is wide", () => {
    const images = [still("/wide.jpg"), poster("/poster.jpg")];
    render({ gallery: images, onGallery: vi.fn(), chips: <span className="test-chip">Series</span> });

    expect(host.querySelector(".library-title-detail")!.classList.contains("has-poster")).toBe(false);
    expect(host.querySelector(".detail-poster")).toBeNull();
    expect(host.querySelector(".gallery-open img")!.getAttribute("src")).toBe("/wide.jpg");
    expect(host.querySelector(".detail-top > .detail-chips")).toBeNull();
    expect(host.querySelector(".hero > .detail-chips .library-detail-chips .test-chip")!.textContent).toBe("Series");
  });

  it("falls back to the poster as the corner image when only a poster is known", () => {
    const onGallery = vi.fn();
    render({ poster: "/poster.jpg", onGallery });
    const corner = host.querySelector<HTMLButtonElement>(".gallery-open")!;
    expect(corner.querySelector("img")?.getAttribute("src")).toBe("/poster.jpg");
    expect(corner.textContent).toContain("Enlarge");
    click(corner);
    expect(onGallery).toHaveBeenCalledWith([], undefined);
  });

  it("shows no gallery trigger when nothing can be shown", () => {
    render({ sources: [], onGallery: vi.fn() });
    expect(host.querySelector(".gallery-open")).toBeNull();
    expect(host.querySelector(".library-title-detail")!.textContent).toContain("No playable version");
  });

  it("clears a broken corner image when another title opens", () => {
    render({ poster: "/missing.jpg", onGallery: vi.fn() });
    act(() => host.querySelector(".gallery-open img")!.dispatchEvent(new Event("error")));
    expect(host.querySelector("img.broken")).not.toBeNull();
    rerender({ identityKey: "second", poster: "/available.jpg", onGallery: vi.fn() });
    expect(host.querySelector("img.broken")).toBeNull();
  });

  it("lays the backdrop on the whole surface, with the hero transparent above it", () => {
    render({ description: "A quiet film." });
    const surface = host.querySelector<HTMLElement>(".library-title-detail")!;
    const hero = host.querySelector<HTMLElement>(".hero.library-detail-hero")!;
    expect(hero.style.backgroundImage).toBe("");
    // Without a backdrop the surface keeps its own gradient rather than going flat black.
    expect(surface.style.backgroundImage).toContain("linear-gradient");
    // The actions follow the synopsis on that same surface, not on a band of their own.
    expect(surface.querySelector(".library-detail-actions")).not.toBeNull();
    expect(surface.querySelector(".library-detail-synopsis")).not.toBeNull();
  });

  it("puts the chosen backdrop on a band of its own behind the surface, not on the hero", () => {
    render({ backdrops: ["/wide.jpg"] });
    const surface = host.querySelector<HTMLElement>(".library-title-detail")!;
    const hero = host.querySelector<HTMLElement>(".hero.library-detail-hero")!;
    // The band has its own height, so the picture never rescales as the content below it grows.
    expect(surface.style.backgroundImage).toBe("");
    expect(host.querySelector<HTMLElement>(".library-title-detail>.detail-backdrop>i:last-child")!.style.backgroundImage).toContain("/wide.jpg");
    expect(hero.style.backgroundImage).toBe("");
  });

  it("draws the play, watched, favourite and open-folder controls on the lower row", () => {
    const onToggleFavorite = vi.fn();
    const onToggleWatched = vi.fn();
    const onOpenFolder = vi.fn();
    render({ sources: [remote("s1", "1080p", 1)], actions: withActions({ favorite: favorite(onToggleFavorite, true) }), watched: false, onToggleWatched, onOpenFolder });
    const row = lowerActions();
    expect(row.querySelector(".library-detail-play button.primary")).not.toBeNull();
    click(favoriteButton());
    expect(onToggleFavorite).toHaveBeenCalledWith(false);
    click(row.querySelector('button[aria-label="Mark watched"]'));
    expect(onToggleWatched).toHaveBeenCalled();
    click(row.querySelector('button[aria-label="Open folder"]'));
    expect(onOpenFolder).toHaveBeenCalled();
    expect(row.querySelector(".detail-secondary .watch-star")).not.toBeNull();
    // The title's own actions repeat at the top, where a series does not hide them under episodes.
    expect(host.querySelector(".library-detail-chips .watch-star")).not.toBeNull();
  });
});

describe("LibraryTitleDetail source picker", () => {
  it("opens the chooser instead of playing when every playable source breaks the active rule", () => {
    const breaking = {
      ...remote("s1", "1080p", 3_000_000_000),
      rules: { balanced: { profileId: "balanced", status: "breaks" as const, reasons: ["size" as const], rank: [1, 2] } },
    };
    const { onPlay } = render({ sources: [breaking], defaultSort: "rule:balanced" });

    expect(host.querySelector(".detail-tech dd")!.textContent).toBe(
      "you choose when you press Play — the source rule allowed no version",
    );
    expect(playButton().disabled).toBe(false);
    click(playButton());
    expect(onPlay).not.toHaveBeenCalled();
    expect(document.querySelector(".library-source-card")).not.toBeNull();
    expect(chosenRow()).toBeUndefined();
  });

  it("keeps Tab navigation inside the dialog", () => {
    render({ sources: [remote("s1", "Large", 30), remote("s2", "Small", 1)] });
    click(host.querySelector(".split-button-toggle"));
    const controls = [...document.querySelectorAll<HTMLButtonElement>(".library-source-card button")];
    controls.at(-1)!.focus();
    act(() => controls.at(-1)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(controls[0]);
    act(() => controls[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(controls.at(-1));
  });

  it("focuses the chosen version when the picker reopens", () => {
    render({ sources: [remote("s1", "Large", 30), remote("s2", "Small", 1)] });
    click(host.querySelector(".split-button-toggle"));
    click(pickerRows().find((row) => row.textContent?.includes("Small"))!);
    click(host.querySelector(".split-button-toggle"));
    // The chosen version now leads the list it is drawn in, and keeps the focus it was left on.
    expect(pickerRows()[0]!.textContent).toContain("Small");
    expect(document.activeElement).toBe(pickerRows()[0]);
  });

  it("closes on Escape and returns focus to the arrow", () => {
    render({ sources: [remote("s1", "1080p", 3_000_000_000), remote("s2", "720p", 1)] });
    const arrow = host.querySelector<HTMLButtonElement>(".split-button-toggle")!;
    click(arrow);
    expect(document.querySelector(".library-source-card")).not.toBeNull();
    expect(document.activeElement).toBe(pickerRows()[0]);
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(document.querySelector(".library-source-card")).toBeNull();
    expect(document.activeElement).toBe(arrow);
  });
});

describe("LibraryTitleDetail saved position", () => {
  const twoVersions = () => [remote("s1", "720p", 1_000_000_000), remote("s2", "1080p", 3_000_000_000)];

  it("shows a clamped progress bar and the formatted position for a known length", () => {
    render({ sources: [remote("s1", "1080p", 1)], progress: { position: 90, duration: 60, sourceKey: key("s1") } });
    const bar = host.querySelector('[role="progressbar"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("100");
    expect(bar.querySelector<HTMLElement>("i")!.style.width).toBe("100%");
    expect(savedText()).toBe("1:30 of 1:00");
  });

  it("shows a completed position as a full bar", () => {
    render({ sources: [remote("s1", "1080p", 1)], progress: { position: 3600, duration: 3600, sourceKey: key("s1") } });
    expect(host.querySelector('[role="progressbar"]')!.getAttribute("aria-valuenow")).toBe("100");
    expect(savedText()).toBe("1:00:00 of 1:00:00");
  });

  it("writes the position without a bar when the length is unknown or unusable", () => {
    render({ sources: [remote("s1", "1080p", 1)], progress: { position: 120, duration: 0, sourceKey: key("s1") } });
    expect(host.querySelector('[role="progressbar"]')).toBeNull();
    expect(savedText()).toBe("Saved position: 2:00");
    rerender({ sources: [remote("s1", "1080p", 1)], progress: { position: 120, duration: Number.NaN, sourceKey: key("s1") } });
    expect(host.querySelector('[role="progressbar"]')).toBeNull();
    expect(savedText()).toBe("Saved position: 2:00");
  });

  it("hides a zero, negative or non-finite position and a position of another source", () => {
    render({ sources: [remote("s1", "1080p", 1)], progress: { position: 0, duration: 100, sourceKey: key("s1") } });
    expect(saved()).toBeNull();
    rerender({ sources: [remote("s1", "1080p", 1)], progress: { position: -70, duration: 100, sourceKey: key("s1") } });
    expect(saved()).toBeNull();
    rerender({ sources: [remote("s1", "1080p", 1)], progress: { position: Number.NaN, duration: 100, sourceKey: key("s1") } });
    expect(saved()).toBeNull();
    rerender({ sources: [remote("s1", "1080p", 1)], progress: { position: 120, duration: 600, sourceKey: "somewhere-else" } });
    // Another row's position is never shown; its room is held until the caller answers for this one.
    expect(host.querySelector(".library-detail-progress:not(.detail-skeleton)")).toBeNull();
    expect(host.textContent).not.toContain("2:00");
  });

  it("plays the chosen source ordinarily and starts it over from the same source", () => {
    const onPlay = vi.fn();
    render({ sources: twoVersions(), progress: { position: 120, duration: 3600, sourceKey: key("s2") }, onPlay });
    click(playButton());
    expect(onPlay.mock.calls.at(-1)![1]).toBeUndefined();
    expect(onPlay.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ sourceId: "s2" }));
    click(startOverButton());
    expect(onPlay.mock.calls.at(-1)![1]).toBe(true);
    expect(onPlay.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ sourceId: "s2" }));
  });

  it("offers neither control while nothing is saved: start over keeps its place, disabled", () => {
    render({ sources: [remote("s1", "1080p", 1)], onClearProgress: vi.fn().mockResolvedValue(true) });
    expect(saved()).toBeNull();
    // The action row is one fixed set: an action this title cannot take now stays, disabled.
    expect(startOverButton()!.disabled).toBe(true);
  });

  it("clears the selected source, disables the button while pending and hides the position on success", async () => {
    const held = deferred<boolean>();
    const onClearProgress = vi.fn(() => held.promise);
    render({ sources: twoVersions(), progress: { position: 120, duration: 3600, sourceKey: key("s2") }, onClearProgress });
    await act(async () => clearButton()!.click());
    expect(onClearProgress).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "s2" }));
    expect(clearButton()!.disabled).toBe(true);
    await act(async () => { held.resolve(true); await Promise.resolve(); });
    await flush();
    expect(saved()).toBeNull();
  });

  it("shows a new saved position after playback following a clear", async () => {
    const sources = [remote("s1", "1080p", 1)];
    render({ sources, progress: { position: 120, duration: 3600, sourceKey: key("s1") }, onClearProgress: vi.fn().mockResolvedValue(true) });
    await clickAsync(clearButton());
    expect(saved()).toBeNull();
    rerender({ sources, progress: { position: 60, duration: 3600, sourceKey: key("s1") } });
    expect(savedText()).toBe("1:00 of 1:00:00");
  });

  it("does not hide another title sharing a provider's version id after a late clear", async () => {
    const held = deferred<boolean>();
    const sources = [remote("s1", "1080p", 1)];
    render({ sources, progress: { position: 120, duration: 3600, sourceKey: key("s1") }, onClearProgress: () => held.promise });
    await act(async () => clearButton()!.click());
    rerender({ identityKey: "another-title", sources, progress: { position: 60, duration: 300, sourceKey: key("s1") } });
    await act(async () => { held.resolve(true); });
    expect(savedText()).toBe("1:00 of 5:00");
  });

  it("keeps the position when the write fails", async () => {
    const onClearProgress = vi.fn().mockResolvedValue(false);
    render({ sources: [remote("s1", "1080p", 1)], progress: { position: 120, duration: 3600, sourceKey: key("s1") }, onClearProgress });
    await clickAsync(clearButton());
    expect(saved()).not.toBeNull();
    expect(clearButton()!.disabled).toBe(false);
  });

  it("does not erase another source's position when the selection changes while clearing", async () => {
    const held = deferred<boolean>();
    render({ sources: twoVersions(), progress: { position: 120, duration: 3600, sourceKey: key("s2") }, onClearProgress: () => held.promise });
    await act(async () => clearButton()!.click());
    rerender({ sources: [remote("s1", "720p", 5_000_000_000), remote("s2", "1080p", 3_000_000_000)], progress: { position: 30, duration: 300, sourceKey: key("s1") } });
    await act(async () => { held.resolve(true); await Promise.resolve(); });
    await flush();
    expect(saved()).not.toBeNull();
    expect(savedText()).toBe("0:30 of 5:00");
  });
});

describe("LibraryTitleDetail save to library", () => {
  it("shows no save action unless the caller asks for one", () => {
    render();
    expect(host.textContent).not.toContain("To library");
  });

  it("queues the version the selector currently holds, not the largest default", () => {
    const onSaveToLibrary = vi.fn();
    render({ sources: [remote("s1", "720p", 1_000_000_000), remote("s2", "1080p", 3_000_000_000)], onSaveToLibrary });
    click(host.querySelector<HTMLButtonElement>(".split-button-toggle"));
    click(pickerRows()[1]!);
    const save = [...host.querySelectorAll<HTMLButtonElement>(".library-detail-actions button")].find((button) => button.textContent?.includes("To library"))!;
    expect(save.disabled).toBe(false);
    click(save);
    expect(onSaveToLibrary).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "s1" }));
  });

  it("holds the action back while no version is selected", () => {
    render({ sources: [], onSaveToLibrary: vi.fn() });
    const save = [...host.querySelectorAll<HTMLButtonElement>(".library-detail-actions button")].find((button) => button.textContent?.includes("To library"))!;
    expect(save.disabled).toBe(true);
  });
});

describe("LibraryTitleDetail favourite and action row", () => {
  const chipsRow = () => host.querySelector(".library-detail-chips");
  const titleChips = (kind: string) => <TitleChips kind={kind} trailer={null} links={[]} onTrailer={vi.fn()} secureMode/>;
  const versions = () => [remote("s1", "720p", 1_000_000_000), remote("s2", "1080p", 3_000_000_000)];
  const saved = { position: 120, duration: 3600, sourceKey: key("s2") };

  it("draws Add to list only when the caller supplies its action", () => {
    const onAddToList = vi.fn();
    render({ actions: withActions({ favorite: favorite(), list: onAddToList }) });
    const add = host.querySelector<HTMLButtonElement>('.detail-secondary button[aria-label="Add to list"]')!;
    expect(add.textContent).toContain("To list");
    expect(add.title).toBe("Add to list");
    click(add);
    expect(onAddToList).toHaveBeenCalledTimes(1);

    rerender({ actions: withActions({ favorite: favorite() }) });
    expect(host.querySelector('.detail-secondary button[aria-label="Add to list"]')).toBeNull();
  });

  it("repeats the favourite and the list after the kind at the top, with the same semantics", () => {
    const onToggleFavorite = vi.fn();
    const onAddToList = vi.fn();
    render({ chips: titleChips("One film"), actions: withActions({ favorite: favorite(onToggleFavorite, true), list: onAddToList }) });
    const row = chipsRow()!;
    const top = row.querySelector<HTMLButtonElement>("button.title-action.watch-star")!;
    expect([...row.children].map((child) => child.className)).toEqual(["title-chips", "title-action watch-star on", "title-action"]);
    expect(top.getAttribute("aria-pressed")).toBe("true");
    expect(top.getAttribute("aria-label")).toBe("Remove from favorites");
    click(top);
    expect(onToggleFavorite).toHaveBeenLastCalledWith(false);
    click(row.querySelector('button[aria-label="Add to list"]'));
    expect(onAddToList).toHaveBeenCalledTimes(1);
    const star = favoriteButton()!;
    expect(row.querySelector(".title-chips")).not.toBeNull();
    expect(star.classList.contains("watch-star")).toBe(true);
    expect(star.classList.contains("on")).toBe(true);
    expect(star.getAttribute("aria-pressed")).toBe("true");
    expect(star.getAttribute("aria-label")).toBe("Remove from favorites");
    expect(star.title).toBe("Remove from favorites");
    click(star);
    expect(onToggleFavorite).toHaveBeenCalledWith(false);
  });

  it("draws the title status only once the server keeps one, after the list and outside the play actions", () => {
    const status = (answer: TitleStatusAnswer | null) => withActions({ favorite: favorite(), list: vi.fn<() => void>(), status: { answer, set: vi.fn() } });
    render({ chips: titleChips("One film"), actions: status({ enabled: true, status: "watching", explicit: false }) });
    const row = chipsRow()!;
    const shown = row.querySelector<HTMLButtonElement>('button[aria-label="Status of this title"]')!;
    expect([...row.children].at(-1)).toBe(shown);
    expect(shown.textContent).toContain("Watching");
    expect(host.querySelector('.detail-secondary button[aria-label="Status of this title"]')).toBeNull();

    for (const none of [status(null), status({ enabled: false, status: null, explicit: false }), withActions()]) {
      rerender({ actions: none });
      expect(host.querySelector('button[aria-label="Status of this title"]')).toBeNull();
    }
  });

  it("keeps one rating button beside a status that arrives later for the same title", () => {
    const props = { chips: titleChips("One film"), identityKey: "movie:tt1", actions: withActions({ rating: { type: "movie", id: "tt1" }, status: { answer: null, set: vi.fn() } }) };
    const loud = vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(props);
    for (const status of ["watching", "finished"] as const) rerender({ ...props, actions: { ...props.actions, status: { answer: { enabled: true, status, explicit: false }, set: vi.fn() } } });
    expect(host.querySelectorAll('button[aria-label="My rating"]').length).toBe(1);
    expect(loud).not.toHaveBeenCalled();
    loud.mockRestore();
  });

  it("draws the same star off and disabled, and no row at all when there is nothing to put in it", () => {
    const onToggleFavorite = vi.fn();
    render({ actions: withActions({ favorite: favorite(onToggleFavorite) }) });
    const star = favoriteButton()!;
    expect(star.classList.contains("on")).toBe(false);
    expect(star.getAttribute("aria-pressed")).toBe("false");
    expect(star.getAttribute("aria-label")).toBe("Add to favorites");
    click(star);
    expect(onToggleFavorite).toHaveBeenCalledWith(true);
    // An owner that cannot star the title right now keeps the control, disabled, in the same place.
    rerender({ actions: withActions({ favorite: { ...favorite(onToggleFavorite, true), disabled: true } }) });
    expect(favoriteButton()!.disabled).toBe(true);
    // Chips without a favourite draw the chips alone; neither of the two draws no row at all.
    rerender({ chips: titleChips("One film") });
    expect(chipsRow()).not.toBeNull();
    expect(chipsRow()!.querySelector("button.watch-star")).toBeNull();
    expect(chipsRow()!.querySelector(".title-chips")).not.toBeNull();
    rerender({});
    expect(chipsRow()).toBeNull();
  });

  it("starts the selected version over from its own icon action, never through the progress reset", () => {
    const onPlay = vi.fn();
    const onClearProgress = vi.fn();
    render({ sources: versions(), progress: saved, onPlay, onClearProgress });
    const start = startOverButton()!;
    expect(start.textContent).toContain("From start");
    expect(start.querySelector("svg")).not.toBeNull();
    expect(start.title).toBe("Play from the start");
    click(start);
    expect(onPlay.mock.calls.at(-1)![1]).toBe(true);
    expect(onPlay.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ sourceId: "s2" }));
    // The two controls stay distinct: the reset forgets the position and is never the way to play.
    expect(onClearProgress).not.toHaveBeenCalled();
    expect(clearButton()).not.toBe(start);
    expect(clearButton()!.getAttribute("aria-label")).toBe("Forget progress");
    expect(lowerActions().querySelector('button[aria-label="Play from the start"]')).toBe(start);
  });

  it("keeps every lower action's callback, name and label, and the play text", () => {
    const onSaveToLibrary = vi.fn();
    const onToggleWatched = vi.fn();
    const onOpenFolder = vi.fn();
    render({ sources: versions(), onSaveToLibrary, watched: true, onToggleWatched, onOpenFolder });
    const action = (name: string) => lowerActions().querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
    // The save split keeps the label it had. The folder's accessible name stays, and its visible label is the short one.
    const save = action("To library");
    expect(save.title).toBe("To library");
    expect(save.querySelector(".library-detail-action-label")!.textContent).toBe("To library");
    const folder = action("Open folder");
    expect(folder.title).toBe("Open folder");
    expect(folder.textContent).toContain("Folder");
    expect(folder.querySelector(".library-detail-action-label")).toBeNull();
    const watched = action("Mark unwatched");
    expect(watched.getAttribute("aria-pressed")).toBe("true");
    expect(watched.textContent).toContain("Watched");
    expect(watched.querySelector(".library-detail-action-label")).toBeNull();
    click(action("To library"));
    expect(onSaveToLibrary).toHaveBeenCalled();
    click(watched);
    expect(onToggleWatched).toHaveBeenCalled();
    click(action("Open folder"));
    expect(onOpenFolder).toHaveBeenCalled();
    expect(playButton().textContent).toContain("Play");
  });
});

describe("LibraryTitleDetail supplementary source groups", () => {
  const group = (over: Partial<LibrarySourceGroup> = {}): LibrarySourceGroup =>
    ({ key: "addon:torrentio", kind: "addon", name: "Torrentio", status: "loaded", streams: [], error: "", ...over });
  const panel = (groups: LibrarySourceGroup[], retry = vi.fn()) => ({ groups, retry });
  const addonGroup = (streams: Stream[]) => panel([group({ streams })]);

  it("offers the arrow beside a single native version, keeps it the default and names the group still out", () => {
    const native = remote("n1", "1080p", 2_000_000_000);
    const { onPlay } = render({ sources: [native], defaultSources: [native], sourceGroups: panel([group({ status: "loading" })]) });
    expect(host.querySelector(".split-button-toggle")).not.toBeNull();
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "n1" }));
    click(host.querySelector(".split-button-toggle"));
    expect(pickerRows()).toHaveLength(1);
    expect(chosenRow()!.textContent).toContain("1080p");
    expect(document.querySelector(".library-source-card")!.textContent).toContain("Asking the other sources");
  });

  it("offers the arrow with no native version at all, but nothing to play", () => {
    render({ sources: [], defaultSources: [], sourceGroups: panel([group({ status: "loading" })]) });
    expect(host.querySelector(".split-button-toggle")).not.toBeNull();
    expect(playButton().disabled).toBe(true);
    click(host.querySelector(".split-button-toggle"));
    expect(pickerRows()).toHaveLength(0);
    expect(document.querySelector(".library-source-card")!.textContent).toContain("Asking the other sources");
  });

  it("sums seven libraries that found nothing into one line and keeps a failure's own retry", () => {
    const retry = vi.fn();
    const many = Array.from({ length: 7 }, (_, index) => group({ key: `remote:lib${index}`, kind: "remote", name: `Library ${index}`, provider: "jellyfin", streams: [] }));
    const failed = group({ key: "remote:bad", kind: "remote", name: "Second", provider: "jellyfin", status: "error", error: "Second is offline" });
    render({ sources: [], defaultSources: [], sourceGroups: panel([...many, failed, group({ key: "remote:pending", kind: "remote", name: "Late", provider: "jellyfin", status: "loading" })], retry) });
    click(host.querySelector(".split-button-toggle"));
    const card = document.querySelector<HTMLElement>(".library-source-card")!;
    // Seven silent libraries are one fact: the list says it once, per-library notes and all.
    expect([...card.querySelectorAll('[role="status"]')].map((node) => node.textContent)).toEqual(["Asking the other sources…"]);
    expect(card.querySelectorAll(".notice")).toHaveLength(1);
    expect(card.querySelector(".notice")!.textContent).toContain("Second is offline");
    click(card.querySelector(".notice button")!);
    expect(retry).toHaveBeenCalledWith("remote:bad");
  });

  it("says once that nothing answered when every group settled empty", () => {
    const settled = [group({ status: "loaded", streams: [] }), group({ key: "remote:lib", kind: "remote", name: "Library", provider: "jellyfin", status: "loaded", streams: [] })];
    render({ sources: [], defaultSources: [], sourceGroups: panel(settled) });
    click(host.querySelector(".split-button-toggle"));
    const card = document.querySelector<HTMLElement>(".library-source-card")!;
    expect([...card.querySelectorAll('[role="status"]')].map((node) => node.textContent)).toEqual(["No active source addon has a stream for this title."]);
  });

  it("keeps a fixed order on the title's own versions when a smaller group row arrives", () => {
    const own = [remote("n1", "1080p", 2_000_000_000), remote("n2", "720p", 900_000_000)];
    const { onPlay } = render({ sources: own, defaultSources: own, defaultSort: "size-asc", sourceGroups: addonGroup([addon("a1", "SD", 100)]) });
    click(playButton());
    expect(onPlay.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ sourceId: "n2" }));
  });

  it("keeps the largest native version as the default when a larger group row arrives", () => {
    const native = remote("n1", "1080p", 2_000_000_000);
    const { onPlay } = render({ sources: [native], defaultSources: [native], sourceGroups: addonGroup([addon("a1", "4K", 8_000_000_000)]) });
    click(playButton());
    expect(onPlay.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ sourceId: "n1" }));
    click(host.querySelector(".split-button-toggle"));
    expect(chosenRow()!.textContent).toContain("1080p");
    expect(pickerRows()).toHaveLength(2);
  });

  it("keeps an explicit group choice across a refresh of the same title", () => {
    const native = remote("n1", "1080p", 2_000_000_000);
    render({ sources: [native], defaultSources: [native], sourceGroups: addonGroup([addon("a1", "4K", 8_000_000_000)]) });
    click(host.querySelector(".split-button-toggle"));
    click(pickerRows().find((row) => row.textContent?.includes("Torrentio"))!);
    const onPlay = rerender({ sources: [remote("n1", "1080p", 2_000_000_000)], defaultSources: [remote("n1", "1080p", 2_000_000_000)], sourceGroups: addonGroup([addon("a1", "4K", 8_000_000_000)]) });
    click(playButton());
    expect(onPlay.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ sourceId: "a1" }));
    click(host.querySelector(".split-button-toggle"));
    expect(chosenRow()!.textContent).toContain("4K");
  });

  it("falls back to the native default when the chosen group row disappears", () => {
    const native = remote("n1", "1080p", 2_000_000_000);
    render({ sources: [native], defaultSources: [native], sourceGroups: addonGroup([addon("a1", "4K", 8_000_000_000)]) });
    click(host.querySelector(".split-button-toggle"));
    click(pickerRows().find((row) => row.textContent?.includes("Torrentio"))!);
    const onPlay = rerender({ sources: [remote("n1", "1080p", 2_000_000_000)], defaultSources: [remote("n1", "1080p", 2_000_000_000)], sourceGroups: addonGroup([]) });
    click(playButton());
    expect(onPlay.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ sourceId: "n1" }));
  });

  it("badges a native row with its provider and an addon row with its transport", () => {
    const native = remote("n1", "1080p", 2_000_000_000);
    render({ sources: [native], defaultSources: [native], sourceGroups: addonGroup([addon("a1", "4K", 8_000_000_000)]), sourceBadge: () => "Jellyfin" });
    click(host.querySelector(".split-button-toggle"));
    // The picker wears the catalogue's own tags: the caller's badge dresses a media server's row,
    // and an addon answer keeps its transport tag with its own name as the caption.
    expect(pickerRows().map((row) => row.querySelector("i")!.textContent)).toEqual(["Jellyfin", "HTTP"]);
    expect(pickerRows()[1]!.querySelector("small")!.textContent).toBe("Torrentio");
    expect(pickerRows()[1]!.textContent).toContain("8.0\u00a0GB");
  });

  it("tags a copy from another library with its own provider, never the one the detail came from", () => {
    const mine = { ...remote("n1", "1080p", 2_000_000_000), provider: "emby" as const, libraryName: "My library" };
    const other = { ...remote("v1", "Another copy", 8_000_000_000), provider: "jellyfin" as const, libraryName: "Second",
      remoteItem: { libraryId: "other", itemId: "9", mediaSourceId: "v1", progressKey: "k" } };
    const copy = (provider: MediaServerProvider, streams: Stream[]) => panel([{ key: "remote:other", kind: "remote", name: "Second", provider, status: "loaded", streams, error: "" }]);
    render({ sources: [mine], defaultSources: [mine], sourceGroups: copy("jellyfin", [other]), sourceBadge: () => "Emby" });
    click(host.querySelector(".split-button-toggle"));
    // An Emby detail offering a Jellyfin copy: the caller's badge is a fallback for a row that
    // names no transport of its own, and it never overrides the row's own provider.
    expect(pickerRows().map((row) => row.querySelector("i")!.textContent)).toEqual(["Emby", "Jellyfin"]);
    expect(pickerRows().map((row) => row.querySelector("small")!.textContent)).toEqual(["Emby · My library", "Jellyfin · Second"]);

    const native = { ...remote("n1", "1080p", 2_000_000_000), provider: "jellyfin" as const, libraryName: "My library" };
    const foreign = { ...remote("v1", "Another copy", 8_000_000_000), provider: "emby" as const, libraryName: "Second",
      remoteItem: { libraryId: "other", itemId: "9", mediaSourceId: "v1", progressKey: "k" } };
    rerender({ sources: [native], defaultSources: [native], sourceGroups: copy("emby", [foreign]), sourceBadge: () => "Jellyfin" });
    click(host.querySelector(".split-button-toggle"));
    expect(pickerRows().map((row) => row.querySelector("i")!.textContent)).toEqual(["Jellyfin", "Emby"]);
    expect(pickerRows().map((row) => row.querySelector("small")!.textContent)).toEqual(["Jellyfin · My library", "Emby · Second"]);
  });

  it("shows an addon answer with a quality name and a long file name exactly as the catalogue does", () => {
    const long = addon("a1", "FullHD", 8_000_000_000);
    long.behaviorHints = { ...long.behaviorHints, filename: "A.Very.Long.Release.Name.2026.2160p.WEB-DL.DDP.mkv" };
    render({ sources: [remote("n1", "1080p", 2_000_000_000)], defaultSources: [remote("n1", "1080p", 2_000_000_000)], sourceGroups: addonGroup([long]) });
    click(host.querySelector(".split-button-toggle"));
    const chosen = pickerRows()[1]!;
    expect(chosen.querySelector("i")!.textContent).toBe("HTTP");
    expect(chosen.querySelector("strong")!.textContent).toBe("FullHD");
    expect(chosen.querySelector("small")!.textContent).toBe("Torrentio");
    expect(chosen.textContent).not.toContain("A.Very.Long");
  });

  it("keeps two libraries' rows apart even when they share a media-source id", () => {
    const mine = { ...remote("v1", "Mine", 2_000_000_000), sourceId: "native-v1" };
    const other = { ...remote("v1", "Another library", 8_000_000_000), sourceId: "other-v1",
      remoteItem: { libraryId: "other", itemId: "9", mediaSourceId: "v1", progressKey: "k" } };
    render({ sources: [mine], defaultSources: [mine], sourceGroups: panel([{ key: "remote:other", kind: "remote", name: "Second", provider: "jellyfin", status: "loaded", streams: [other], error: "" }]) });
    click(host.querySelector(".split-button-toggle"));
    click(pickerRows().find((row) => row.textContent?.includes("Another library"))!);
    click(playButton());
    expect(host.querySelector(".library-detail-play button.primary")).toBeDefined();
    const onPlay = rerender({ sources: [mine], defaultSources: [mine], sourceGroups: panel([{ key: "remote:other", kind: "remote", name: "Second", provider: "jellyfin", status: "loaded", streams: [other], error: "" }]) });
    click(playButton());
    expect(onPlay.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ sourceId: "other-v1" }));
  });

  it("never silently defaults to a group row when the native default is explicitly null", () => {
    const only = addon("a1", "4K", 8_000_000_000);
    const { onPlay } = render({ sources: [], defaultSources: null, sourceGroups: addonGroup([only]) });
    expect(host.querySelector(".split-button-toggle")).not.toBeNull();
    expect(playButton().disabled).toBe(true);
    click(host.querySelector(".split-button-toggle"));
    expect(chosenRow()).toBeUndefined();
    // The viewer can still pick the row a group answered themselves.
    click(pickerRows()[0]!);
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "a1" }));
  });

  it("keeps native rows first and ranks group rows by the size their text reported", () => {
    const native = remote("n1", "1080p", 1_000_000_000);
    const hinted = addon("a1", "2 GB hint", 2_000_000_000);
    const text = { ...addon("a2", "20 GB text"), title: "\ud83d\udcbe 20 GB" };
    const { onPlay } = render({ sources: [native], defaultSources: [native], sourceGroups: addonGroup([hinted, text]) });
    click(playButton());
    expect(onPlay.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ sourceId: "n1" }));
    click(host.querySelector(".split-button-toggle"));
    expect(pickerRows()[0]!.textContent).toContain("1080p");
    expect(pickerRows()[1]!.textContent).toContain("20 GB text");
    expect(pickerRows()[2]!.textContent).toContain("2 GB hint");
  });

  it("shows a group that failed with its own retry, and asks only that one again", () => {
    const retry = vi.fn();
    const native = remote("n1", "1080p", 2_000_000_000);
    render({ sources: [native], defaultSources: [native], sourceGroups: panel([group({ status: "error", error: "Torrentio is down" })], retry) });
    click(host.querySelector(".split-button-toggle"));
    const failed = document.querySelector<HTMLElement>(".library-source-card .notice")!;
    expect(failed.textContent).toContain("Torrentio is down");
    click(failed.querySelector("button"));
    expect(retry).toHaveBeenCalledWith("addon:torrentio");
  });

  it("filters the unified list by source class and language", () => {
    const native = remote("n1", "1080p", 2_000_000_000);
    render({ sources: [native], defaultSources: [native], sourceGroups: addonGroup([addon("a1", "4K", 8_000_000_000)]) });
    click(host.querySelector(".split-button-toggle"));
    const addonField = document.querySelectorAll<HTMLSelectElement>(".library-source-card .stream-filters select")[0]!;
    expect([...addonField.options].map((option) => option.textContent)).toEqual([
      "All sources (2)", "Local files (1)", "Torrentio (1)",
    ]);
    act(() => { addonField.value = "addon:torrentio"; addonField.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(pickerRows()).toHaveLength(1);
    expect(pickerRows()[0]!.textContent).toContain("Torrentio");
  });

  it("keeps the picked source in the menu when the language left it no row, and offers the way back", () => {
    const native = remote("n1", "1080p English", 1_000_000_000);
    const czech = addon("a1", "4K CZ dabing", 8_000_000_000);
    const english = addon("a2", "4K English", 8_000_000_000);
    render({ sources: [native], defaultSources: [native], sourceGroups: addonGroup([czech]) });
    click(host.querySelector(".split-button-toggle"));
    const fields = () => document.querySelectorAll<HTMLSelectElement>(".library-source-card .stream-filters select");
    act(() => { fields()[0]!.value = "addon:torrentio"; fields()[0]!.dispatchEvent(new Event("change", { bubbles: true })); });
    act(() => { fields()[1]!.value = "cs"; fields()[1]!.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(pickerRows()).toHaveLength(1);
    // The group answers again without its Czech row: the menu must still hold the value the list is
    // filtered by, or the browser would show "All sources" over an empty, still-filtered list.
    rerender({ sources: [remote("n1", "1080p English", 1_000_000_000)], defaultSources: [remote("n1", "1080p English", 1_000_000_000)], sourceGroups: addonGroup([english]) });
    expect(pickerRows()).toHaveLength(0);
    const source = () => document.querySelector<HTMLSelectElement>(".library-source-card .stream-filters select")!;
    expect(source().value).toBe("addon:torrentio");
    expect([...source().options].map((option) => option.textContent)).toEqual(["All sources (0)", "Torrentio (0)"]);
    const notice = document.querySelector<HTMLElement>(".library-source-card [role=status]")!;
    expect(notice.textContent).toContain("None of the 1 sources matches the filter.");
    const clear = [...document.querySelectorAll<HTMLButtonElement>(".library-source-card button")].find((button) => button.textContent === "Clear filters")!;
    expect(clear).toBeDefined();
    click(clear);
    expect(source().value).toBe("");
    expect(fields()[1]!.value).toBe("");
    expect(pickerRows()).toHaveLength(2);
  });
});

function PendingGroupControl() {
  const [pending, setPending] = useState(false);
  const groups: LibrarySourceGroup[] = [{ key: "addon:a", kind: "addon", name: "Torrentio", status: pending ? "loading" : "error", streams: [], error: "gone" }];
  return <LibraryTitleDetail identityKey="t1" title="One" actions={withActions()} sources={[remote("s1", "1080p")]} onPlay={vi.fn()}
    sourceGroups={{ groups, retry: () => setPending(true) }}/>;
}

it("keeps keyboard focus inside the picker after a retry removes its button", () => {
  const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([new DOMRect(0, 0, 100, 40)] as unknown as DOMRectList);
  try {
    act(() => root.render(<PendingGroupControl/>));
    click(host.querySelector(".split-button-toggle"));
    const button = [...document.querySelectorAll<HTMLButtonElement>(".library-source-card button")].find(node => node.textContent === "Try again")!;
    button.focus();
    click(button);
    expect(document.activeElement).toBe(document.body);
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
    expect(document.querySelector('[role="dialog"]')?.contains(document.activeElement)).toBe(true);
  } finally { rects.mockRestore(); }
});


it("shows deduplicated addon notices as messages without turning them into sources", () => {
  const native = remote("native", "Native version", 100);
  const notice: Stream = { sourceId: "notice-one", kind: "unsupported", playable: false,
    addonName: "Provider", title: "Your subscription has expired" };
  render({ sources: [native], sourceGroups: { retry: vi.fn(), groups: [
    { key: "addon:one", kind: "addon", name: "Provider", status: "loaded", error: "", streams: [notice] },
    { key: "addon:two", kind: "addon", name: "Provider copy", status: "loaded", error: "", streams: [{ ...notice, sourceId: "notice-two" }] },
  ] } });
  click(host.querySelector(".split-button-toggle"));
  const notices = document.querySelectorAll(".library-source-card .notice");
  expect(notices).toHaveLength(1);
  expect(notices[0]!.textContent).toContain("Provider");
  expect(notices[0]!.textContent).toContain("Your subscription has expired");
  expect(pickerRows()).toHaveLength(1);
  expect(chosenRow()!.textContent).toContain("Native version");
});

describe("LibraryTitleDetail play split", () => {
  it("gives the arrow the accent as well, so the whole split is one control", () => {
    render({ sources: [remote("s1", "1080p", 3_000_000_000), remote("s2", "720p", 1)] });
    const arrow = host.querySelector<HTMLButtonElement>(".library-detail-play button.split-button-toggle")!;
    expect(arrow.classList.contains("primary")).toBe(true);
    expect(playButton().classList.contains("primary")).toBe(true);
  });
});

describe("LibraryTitleDetail device download", () => {
  const local: Stream = { sourceId: "l1", kind: "library", playable: true, name: "Heat", localPath: "Films/Heat.mkv" };
  const deviceButton = () => host.querySelector<HTMLButtonElement>('.library-detail-actions button[aria-label="Save to this device"]');
  const capabilities = (downloadToDevice: boolean) =>
    ({ rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: true, downloadToDevice });

  it("saves the selected file to the device when the caller offers it", () => {
    const onDownloadToDevice = vi.fn();
    render({ sources: [local], onDownloadToDevice });
    expect(deviceButton()).not.toBeNull();
    click(deviceButton());
    expect(onDownloadToDevice).toHaveBeenCalledWith(local);
  });

  it("hides it when the caller passes no device path at all", () => {
    render({ sources: [local] });
    expect(deviceButton()).toBeNull();
  });

  it("offers it for a remote original too, and hides it only where the account may not save", () => {
    const onDownloadToDevice = vi.fn();
    render({ sources: [remote("s1", "1080p", 1)], onDownloadToDevice });
    // The caller hands this row to the server, which reads a media server's own original through its
    // proxy; nothing here keeps it from the device.
    expect(deviceButton()).not.toBeNull();
    rerender({ sources: [{ ...local, capabilities: capabilities(false) }], onDownloadToDevice });
    // A row that may not go to the device leaves the action in its place, disabled.
    expect(deviceButton()!.disabled).toBe(true);
    rerender({ sources: [{ ...local, capabilities: capabilities(true) }], onDownloadToDevice });
    expect(deviceButton()).not.toBeNull();
  });

  it("follows the pocket state of the selected file and removes a ready one through the same action", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage } } } });
    const stop = listenToPocket();
    const pocketDeviceButton = () => [...host.querySelectorAll<HTMLButtonElement>(".library-detail-actions button")]
      .find((button) => ["Saving to this device…", "Remove from this device", "Save to this device"].includes(button.getAttribute("aria-label") ?? ""))!;
    const say = (state: "loading" | "ready") => act(() => {
      window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: [{
        id: "pocket-heat", path: "Films/Heat.mkv", name: "Heat", state, received: 10, size: 20,
      }] }));
    });
    try {
      say("loading");
      render({
        sources: [local], onDownloadToDevice: vi.fn(), onSaveToLibrary: vi.fn(), onSaveElsewhere: vi.fn(),
        saveSupported: () => false,
      });
      expect(pocketDeviceButton().disabled).toBe(true);
      expect(pocketDeviceButton().getAttribute("aria-label")).toBe("Saving to this device…");
      expect(host.querySelector<HTMLButtonElement>(".library-detail-save .split-button-toggle")!.disabled).toBe(false);
      say("ready");
      vi.spyOn(window, "confirm").mockReturnValue(true);
      expect(pocketDeviceButton().getAttribute("aria-label")).toBe("Remove from this device");
      await act(async () => { pocketDeviceButton().click(); await Promise.resolve(); });
      expect(postMessage).toHaveBeenLastCalledWith({ type: "drop", ids: ["pocket-heat"] });
    } finally {
      stop();
      Reflect.deleteProperty(window, "webkit");
      vi.unstubAllGlobals();
    }
  });
});

describe("LibraryTitleDetail save split", () => {
  it("keeps one save button without an elsewhere action and splits when the caller offers one", () => {
    const onSaveToLibrary = vi.fn();
    render({ sources: [remote("s1", "1080p", 1)], onSaveToLibrary });
    expect(host.querySelector(".library-detail-actions .split-button")).toBeNull();
    expect(lowerActions().querySelector('button[aria-label="To library"]')).not.toBeNull();

    const onSaveElsewhere = vi.fn();
    const stream = remote("s1", "1080p", 1);
    rerender({ sources: [stream], onSaveToLibrary, onSaveElsewhere });
    const split = lowerActions().querySelector(".split-button")!;
    const [main, arrow] = [...split.querySelectorAll("button")];
    click(main!);
    expect(onSaveToLibrary).toHaveBeenCalled();
    expect(onSaveElsewhere).not.toHaveBeenCalled();
    click(arrow!);
    expect(onSaveElsewhere).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "s1" }));
  });
});

/** A file the viewer's own library holds: named by its path, and by a name that may match
 *  another copy of the same film. */
const local = (path: string, name: string, bytes?: number): Stream => ({
  sourceId: `lib:${path}`, kind: "library", playable: true, localPath: path, libraryName: "Films", name,
  behaviorHints: { filename: name, ...(bytes === undefined ? {} : { videoSize: bytes }) },
});

describe("LibraryTitleDetail stored source", () => {
  /** A row as the server hands it over: its own label and the handle a position is stored by. */
  const stored = (id: string, name: string, size: number, seed: string): Stream =>
    ({ ...addon(id, name, size), stableKey: `${seed}:${seed.repeat(24)}` });
  const group = (streams: Stream[]): LibrarySourceGroup =>
    ({ key: "addon:torrentio", kind: "addon", name: "Torrentio", status: "loaded", streams, error: "" });

  it("opens on the source the stored position names, not on the largest one", () => {
    const row = stored("stored-row", "Torrent", 10, "a");
    const { onPlay } = render({
      sources: [stored("big", "Remux 4K", 9_000_000_000, "b"), row],
      resumeStableKey: row.stableKey,
    });
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "stored-row" }));
  });

  it("opens on a row a supplementary group answered", () => {
    const row = stored("group-row", "Torrent 4K", 4_000_000_000, "c");
    const { onPlay } = render({
      sources: [remote("s1", "1080p", 3_000_000_000)],
      sourceGroups: { groups: [group([row])], retry: vi.fn() },
      resumeStableKey: row.stableKey,
    });
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "group-row" }));
  });

  it("keeps its own default while the named source is not among the rows it holds", () => {
    const { onPlay } = render({ sources: [addon("big", "Remux 4K", 9_000_000_000)], resumeStableKey: `d:${"d".repeat(24)}` });
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "big" }));
  });

  it("lets the viewer's own pick win over the stored source", () => {
    const row = stored("stored-row", "Torrent", 10, "a");
    const { onPlay } = render({ sources: [stored("big", "Remux 4K", 9_000_000_000, "b"), row], resumeStableKey: row.stableKey });
    click(host.querySelector(".split-button-toggle"));
    // The stored row leads the list; the viewer takes the other one.
    click(pickerRows().find((node) => node.textContent?.includes("Remux 4K"))!);
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "big" }));
  });

  const qualityProfiles: SourceProfile[] = [
    { id: "balanced", nameKey: "rules.preset.balanced", template: "rules", revision: 1, operations: ["play"], policy: {} as SourceProfile["policy"] },
    { id: "best", nameKey: "rules.preset.best", template: "rules", revision: 1, operations: ["play"], policy: {} as SourceProfile["policy"] },
  ];
  const smallAndBig = () => {
    const small = {
      ...remote("small", "SMALL", 2_600_000_000),
      stableKey: "small-key",
      rules: {
        balanced: { profileId: "balanced", status: "meets" as const, reasons: [], rank: [0] },
        best: { profileId: "best", status: "meets" as const, reasons: [], rank: [1] },
      },
    };
    const big = {
      ...remote("big", "BIG", 9_800_000_000),
      stableKey: "big-key",
      rules: {
        balanced: { profileId: "balanced", status: "meets" as const, reasons: [], rank: [1] },
        best: { profileId: "best", status: "meets" as const, reasons: [], rank: [0] },
      },
    };
    return { small, big };
  };
  const chooserSort = () => [...document.querySelectorAll<HTMLSelectElement>(".library-source-card .stream-filters select")].at(-1)!;
  const closeChooser = () => {
    const close = document.querySelector<HTMLButtonElement>(".library-source-card .dialog-foot button");
    if (close) click(close);
  };

  it("plays the item's own version when the rule passes none of them, on a library or media server item", () => {
    const refused = (id: string, size: number) => ({
      ...remote(id, id.toUpperCase(), size),
      rules: { balanced: { profileId: "balanced", status: "breaks" as const, reasons: ["language" as const], rank: [1] } },
    });
    const own = [refused("small", 2_600_000_000), refused("big", 9_800_000_000)];
    const { onPlay } = render({ sources: own, defaultSources: own, ownFallback: true, sourceProfiles: qualityProfiles, defaultSort: "rule:balanced" });
    expect(host.querySelector(".detail-tech")!.textContent).toContain("BIG");
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "big" }));
  });

  it("opens a library file's detail on the file even when a row beside it passes the rule", () => {
    const file = { ...local("Films/Heat.mkv", "Heat.mkv", 183_000_000),
      rules: { balanced: { profileId: "balanced", status: "breaks" as const, reasons: ["resolutionLow" as const], rank: [0, 2] } } };
    const other = { ...addon("other", "OTHER", 950_000_000),
      rules: { balanced: { profileId: "balanced", status: "meets" as const, reasons: [], rank: [1, 0] } } };
    const { onPlay } = render({ sources: [file, other], preferLocalCopy: true, sourceProfiles: qualityProfiles, defaultSort: "rule:balanced" });
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "lib:Films/Heat.mkv" }));
  });

  it("lets the rule pick past a breaking library copy anywhere else", () => {
    const file = { ...local("Films/Heat.mkv", "Heat.mkv", 183_000_000),
      rules: { balanced: { profileId: "balanced", status: "breaks" as const, reasons: ["resolutionLow" as const], rank: [0, 2] } } };
    const other = { ...addon("other", "OTHER", 950_000_000),
      rules: { balanced: { profileId: "balanced", status: "meets" as const, reasons: [], rank: [1, 0] } } };
    const { onPlay } = render({ sources: [file, other], sourceProfiles: qualityProfiles, defaultSort: "rule:balanced" });
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "other" }));
  });

  it("keeps a media server item on its own version when a row beside it passes the rule", () => {
    const own = { ...remote("own", "OWN", 183_000_000),
      rules: { balanced: { profileId: "balanced", status: "breaks" as const, reasons: ["resolutionLow" as const], rank: [1] } } };
    const other = { ...remote("other", "OTHER", 950_000_000),
      rules: { balanced: { profileId: "balanced", status: "meets" as const, reasons: [], rank: [0] } } };
    render({ sources: [own, other], defaultSources: [own], ownFallback: true, sourceProfiles: qualityProfiles, defaultSort: "rule:balanced" });
    expect(host.querySelector(".detail-tech")!.textContent).toContain("OWN");
  });

  it("asks for a choice when the rule passes no addon row of a catalogue title", () => {
    const refused = { ...remote("only", "ONLY", 2_600_000_000),
      rules: { balanced: { profileId: "balanced", status: "breaks" as const, reasons: ["language" as const], rank: [1] } } };
    render({ sources: [refused], sourceProfiles: qualityProfiles, defaultSort: "rule:balanced" });
    expect(host.querySelector(".detail-tech")!.textContent).not.toContain("ONLY");
  });

  it("re-picks the rule's winner when the viewer changes sort in the chooser", () => {
    const { small, big } = smallAndBig();
    const { onPlay } = render({
      sources: [small, big],
      resumeStableKey: small.stableKey,
      sourceProfiles: qualityProfiles,
      defaultSort: "rule:balanced",
    });
    expect(host.querySelector(".detail-tech")!.textContent).toContain("Jellyfin");
    expect(host.querySelector(".detail-tech")!.textContent).toContain("SMALL");
    click(host.querySelector(".split-button-toggle"));
    expect(chosenRow()!.textContent).toContain("SMALL");
    act(() => {
      const sort = chooserSort();
      sort.value = "rule:best";
      sort.dispatchEvent(new Event("change", { bubbles: true }));
    });
    // The dialog stays open on the new pick, so the viewer sees what the order chose.
    expect(document.querySelector(".library-source-card")).not.toBeNull();
    expect(chosenRow()!.textContent).toContain("BIG");
    closeChooser();
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "big" }));
  });

  it("keeps the stored source when the chooser opens and closes without a sort change", () => {
    const { small, big } = smallAndBig();
    const { onPlay } = render({
      sources: [small, big],
      resumeStableKey: small.stableKey,
      sourceProfiles: qualityProfiles,
      defaultSort: "rule:balanced",
    });
    click(host.querySelector(".split-button-toggle"));
    expect(chosenRow()!.textContent).toContain("SMALL");
    closeChooser();
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "small" }));
  });
});

describe("LibraryTitleDetail initial source", () => {
  it("opens on the local file the caller picked, listed once beside the addon answer", () => {
    const picked = local("Films/Heat.mkv", "Heat.mkv", 500);
    const { onPlay } = render({ sources: [local("Films/Heat.mkv", "Heat.mkv", 500), remote("s2", "1080p", 3_000_000_000)], initialSource: picked });
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Films/Heat.mkv" }));
    click(host.querySelector(".split-button-toggle"));
    expect(pickerRows().filter((row) => row.textContent?.includes("Heat.mkv"))).toHaveLength(1);
    expect(chosenRow()!.textContent).toContain("Heat.mkv");
  });

  it("opens on a remote version the caller picked, even one the listing does not hold", () => {
    const { onPlay } = render({ sources: [remote("s1", "1080p", 3_000_000_000)], initialSource: remote("s9", "Another copy", 10) });
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "s9" }));
  });

  it("opens on an addon answer the caller picked", () => {
    const { onPlay } = render({ sources: [addon("a2", "1080p", 1_000)], initialSource: addon("picked-row", "Torrent 4K", 4_000_000_000) });
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "picked-row" }));
  });

  it("keeps a source the viewer picked before opening the detail ahead of the stored row", () => {
    // `initialSource` is passed only for a row the viewer chose in the catalogue panel (App's
    // pickedRef), so it is an explicit pick and outranks the resumed version.
    const resume = { ...addon("resumed-row", "Resumed torrent", 20), stableKey: `a:${"a".repeat(24)}` };
    const picked = { ...addon("picked-row", "Picked torrent", 30), stableKey: `b:${"b".repeat(24)}` };
    const { onPlay } = render({
      sources: [picked, resume],
      initialSource: picked,
      resumeStableKey: resume.stableKey,
    });
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "picked-row" }));
  });

  it("lets the viewer take another row over the one the detail opened on", () => {
    const { onPlay } = render({ sources: [addon("a2", "1080p", 1_000)], initialSource: addon("picked-row", "Torrent 4K", 4_000_000_000) });
    click(host.querySelector(".split-button-toggle"));
    click(pickerRows()[1]!);
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "a2" }));
  });

  it("keeps the opened row when the listing arrives after it, and never prefers a larger one", () => {
    const picked = addon("picked-row", "Torrent", 10);
    render({ sources: null, initialSource: picked });
    expect(playButton().disabled).toBe(false);
    const onPlay = rerender({ sources: [addon("big", "Remux 4K", 9_000_000_000), addon("picked-row", "Torrent", 10)], initialSource: picked });
    click(host.querySelector(".split-button-toggle"));
    expect(chosenRow()!.textContent).toContain("Torrent");
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "picked-row" }));
  });

  it("opens another title on its own default rather than the previous title's row", () => {
    const picked = addon("picked-row", "Torrent", 10);
    render({ sources: [addon("big", "Remux 4K", 9_000_000_000)], initialSource: picked });
    const onPlay = rerender({ identityKey: "t2", sources: [addon("big", "Remux 4K", 9_000_000_000)] });
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "big" }));
  });

  it("keeps its own default when no row is named", () => {
    const { onPlay } = render({ sources: [addon("small", "720p", 10), addon("big", "1080p", 2_000_000_000)] });
    click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "big" }));
  });
});

describe("LibraryTitleDetail hero slots and the source that will play", () => {
  const follows = (earlier: Element, later: Element) =>
    Boolean(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING);

  it("draws the facts line from factsExtra alone and places the hero lines and the rows", () => {
    render({
      factsExtra: <em className="age-badge">PG</em>,
      heroExtra: <p className="original-line">Original</p>,
      extras: <section className="title-extras">Cast</section>,
      description: "A quiet film.",
    });
    const copy = host.querySelector(".detail-copy")!;
    const facts = copy.querySelector(".meta-line")!;
    const hero = copy.querySelector(".original-line")!;
    const synopsis = copy.querySelector(".library-detail-synopsis")!;
    expect(facts.textContent).toBe("PG");
    expect(follows(facts, hero)).toBe(true);
    expect(follows(hero, synopsis)).toBe(true);
    const actions = host.querySelector(".library-detail-actions")!;
    expect(follows(actions, host.querySelector(".title-extras")!)).toBe(true);
    expect(host.querySelector(".split-button-toggle")).toBeNull();
    expect(host.querySelector(".detail-tech")!.textContent).toContain("Jellyfin");
    expect(host.querySelector(".detail-tech")!.textContent).toContain("2.0\u00a0GB");
  });

  it("keeps the host facts and appends the extra at the end of the same line", () => {
    render({ facts: "1995 · Crime", factsExtra: <em className="age-badge">R</em> });
    const line = host.querySelector(".library-detail-hero .meta-line")!;
    expect(line.textContent).toBe("1995 · Crime R");
    expect(line.querySelector(".age-badge")!.textContent).toBe("R");
  });

  it("draws facts as separate pieces without changing the line", () => {
    const facts = "2017–2026 · Drama · 25 min";
    render({ facts });
    const line = host.querySelector(".library-detail-hero .meta-line")!;

    expect(line.querySelectorAll(".meta-fact")).toHaveLength(3);
    expect(line.textContent).toBe(facts);
  });

  it("names the source and the release file when the file name is not that source", () => {
    render({ sources: [addon("a1", "FullHD", 1_000)] });
    expect(host.querySelector(".detail-tech")!.textContent).toContain("Torrentio");
    expect(host.querySelector(".source-file")).toBeNull();
    rerender({ sources: [{ ...addon("a1", "FullHD", 1_000), behaviorHints: { filename: "Show.2020.1080p.mkv", videoSize: 1_000 } }] });
    expect(host.querySelector(".detail-tech")!.textContent).toContain("Torrentio");
    expect(host.querySelector(".source-file")!.textContent).toBe("Show.2020.1080p.mkv");
  });

  it("shows a local file name beside its library, and the skeleton stays unlabelled", () => {
    render({ sources: [{
      sourceId: "lib:Films/Heat.mkv", kind: "library", playable: true, localPath: "Films/Heat.mkv", libraryName: "Films",
      name: "Heat.mkv", behaviorHints: { filename: "Heat.mkv" },
    }] });
    expect(host.querySelector(".detail-tech")!.textContent).toContain("Films");
    expect(host.querySelector(".source-file")!.textContent).toBe("Heat.mkv");
    rerender({ identityKey: "t2", sources: null });
    expect(host.querySelector(".library-detail-source.detail-skeleton")).not.toBeNull();
    expect(host.querySelector(".detail-tech")).toBeNull();
    expect(host.querySelector(".source-file")).toBeNull();
  });

  it("keeps another episode's source box dimmed in place of the skeleton while its own is read", () => {
    const heat = { sourceId: "lib:Films/Heat.mkv", kind: "library", playable: true, localPath: "Films/Heat.mkv", libraryName: "Films",
      name: "Heat.mkv", behaviorHints: { filename: "Heat.mkv" } } as const;
    render({ identityKey: "show:1:1", backdropKey: "show", sources: [heat] });
    rerender({ identityKey: "show:2:1", backdropKey: "show", sources: null });
    const stale = host.querySelector(".detail-tech.detail-tech-stale")!;
    expect(stale.querySelector(".source-file")!.textContent).toBe("Heat.mkv");
    expect(stale.querySelector(".detail-tech-stale-rows")!.hasAttribute("inert")).toBe(true);
    expect(stale.hasAttribute("inert")).toBe(false);
    expect(host.querySelector(".detail-tech-skeleton")).toBeNull();
    rerender({ identityKey: "film", sources: null });
    expect(host.querySelector(".detail-tech")).toBeNull();
    expect(host.querySelector(".detail-tech-skeleton")).not.toBeNull();
  });

  it("puts the loading, stale and ready technical source box below both detail columns, after the actions", () => {
    const gallery = [poster("/poster.jpg")];
    const onGallery = vi.fn();
    const chips = <span className="test-chip">Series</span>;
    const expectBelowGrid = () => {
      const top = host.querySelector(".detail-top")!;
      const grid = top.querySelector(":scope > .detail-top-grid")!;
      const tech = top.querySelector(":scope > .detail-tech, :scope > .detail-tech-skeleton")!;
      expect(tech).not.toBeNull();
      const children = [...top.children];
      const actions = top.querySelector(":scope > .library-detail-actions")!;
      expect(children.indexOf(grid)).toBeLessThan(children.indexOf(actions));
      expect(actions.nextElementSibling).toBe(tech);
      expect(grid.contains(tech)).toBe(false);
      return tech;
    };

    render({ gallery, onGallery, chips, identityKey: "show:1:1", backdropKey: "show", sources: null });
    expect(expectBelowGrid().classList.contains("detail-tech-skeleton")).toBe(true);

    rerender({ gallery, onGallery, chips, identityKey: "show:1:1", backdropKey: "show", sources: [remote("s1", "1080p")] });
    expect(expectBelowGrid().classList.contains("detail-tech")).toBe(true);

    rerender({ gallery, onGallery, chips, identityKey: "show:2:1", backdropKey: "show", sources: null });
    expect(expectBelowGrid().classList.contains("detail-tech-stale")).toBe(true);
  });

  it("draws the ratings that are known and leaves the row out when none are", () => {
    render({ ratings: <DetailRatings age={<em className="age-badge">15+</em>} imdb="9.3" tmdb={8.7} tmdbVotes={32000}/> });
    const row = host.querySelector(".detail-ratings")!;
    expect(row.querySelector(".age-badge")!.textContent).toBe("15+");
    expect(row.querySelector(".imdb")!.textContent).toBe("IMDb");
    expect(row.textContent).toContain("9.3");
    expect(row.querySelector(".tmdb")!.textContent).toBe("TMDB");
    expect(row.textContent).toContain(new Intl.NumberFormat("en-GB", { notation: "compact" }).format(32000));
    rerender({});
    expect(host.querySelector(".detail-ratings")).toBeNull();
  });

  it("reads video, audio, subtitles and the file from the selected version", () => {
    render({ sources: [{
      ...addon("a1", "Release", 6_700_000_000),
      audioLanguages: ["cs", "en"],
      subtitleLanguages: ["cs"],
      subtitles: [{ subtitleId: "one" }, { subtitleId: "two" }],
      videoFacts: { heightPixels: 2160, codec: "hevc", range: "hdr" },
      behaviorHints: { filename: "Film.DTS-HD.MA.7.1.mkv", videoSize: 6_700_000_000 },
    }] });
    const tech = host.querySelector(".detail-tech")!;
    expect(tech.textContent).toContain("2160p");
    expect(tech.querySelector(".tag.hdr")!.textContent).toBe("HDR10");
    expect(tech.textContent).toContain("HEVC");
    expect(tech.textContent).toContain("Czech");
    expect(tech.textContent).toContain("English");
    expect(tech.textContent).toContain("DTS-HD MA 7.1");
    expect(tech.textContent).toContain("+ 2 from addons");
    expect(host.querySelector(".source-file")!.textContent).toBe("Film.DTS-HD.MA.7.1.mkv");
  });

  it("names the sound the server read out of the file over what its name advertises", () => {
    render({ sources: [{
      ...addon("a1", "Release", 6_700_000_000),
      audioFacts: { codec: "eac3", channels: 6 },
      behaviorHints: { filename: "Film.AAC.2.0.mkv", videoSize: 6_700_000_000 },
    }] });
    const tech = host.querySelector(".detail-tech")!;
    expect(tech.textContent).toContain("DD+ 5.1");
    expect(tech.textContent).not.toContain("AAC 2.0");
  });

  it("opens the source chooser from the count of the other versions", () => {
    render({ sources: [remote("s1", "720p", 1), remote("s2", "1080p", 3_000_000_000), remote("s3", "Small", 10)] });
    const more = host.querySelector<HTMLButtonElement>(".detail-versions")!;
    expect(more.textContent).toContain("2 more");
    click(more);
    expect(document.querySelector(".library-source-card")).not.toBeNull();
  });

  it("opens the trailer overlay from the secondary action", () => {
    const onTrailer = vi.fn();
    render({ trailer: { youtubeId: "abcdefghijk", title: "Trailer", provider: "tmdb" }, onTrailer });
    click(host.querySelector('.detail-secondary button[aria-label="TRAILER"]'));
    expect(onTrailer).toHaveBeenCalledWith({ youtubeId: "abcdefghijk", title: "Trailer", provider: "tmdb" });
  });
});

describe("LibraryTitleDetail video row of a local file", () => {
  it("reads the resolution from the file name and never shows the source badge as video", () => {
    render({ sources: [local("films/Heat.1995.1080p.BluRay.mkv", "Heat.1995.1080p.BluRay.mkv")] });
    const terms = () => [...host.querySelectorAll(".detail-tech dt")].map((term) => term.textContent);
    expect(terms()).toContain("Video");
    expect(host.querySelector(".detail-tech")!.textContent).toContain("1080p");

    render({ sources: [local("films/12 let v řetězech.avi", "12 let v řetězech.avi")] });
    // The row keeps its place; with nothing to tell it reads as a dash, never the source badge.
    const videoValue = [...host.querySelectorAll(".detail-tech dt")].find((term) => term.textContent === "Video")!.nextElementSibling!;
    expect(videoValue.textContent).toBe("—");
    expect(host.querySelector(".detail-tech")!.textContent).not.toContain("LOCAL");
  });
});

describe("LibraryTitleDetail source row names the version", () => {
  it("shows the selected version's own label beside its addon", () => {
    render({ sources: [addon("a1", "E2E 720p", 900)] });
    expect(host.querySelector(".detail-tech .detail-version")!.textContent).toBe("E2E 720p");
  });
});

describe("LibraryTitleDetail source inspection", () => {
  const inspectTrack = (language?: string): Track => ({ index: 0, codec: "aac", ...(language === undefined ? {} : { language }) });
  const inspection = (audioTracks: Track[], subtitleTracks: Track[]): Inspection => ({ audioTracks, subtitleTracks });
  const techRow = (label: string) => {
    const term = [...host.querySelectorAll(".detail-tech dt")].find((node) => node.textContent === label);
    return term?.nextElementSibling as HTMLElement | null;
  };

  it("reads the preselected inspectable source once and keeps the picker's listing languages", async () => {
    const source = addon("a1", "Film.CZ.1080p.mkv", 2_000);
    const other = addon("a2", "Film.720p.mkv", 1_000);
    const pending = deferred<Inspection>();
    const inspect = vi.fn((_stream: Stream, _signal: AbortSignal) => pending.promise);
    render({ sources: [source, other], initialSource: source, inspect });

    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect).toHaveBeenCalledWith(source, expect.any(AbortSignal));
    expect(techRow("Audio")!.textContent).toContain("reading the tracks…");

    await act(async () => { pending.resolve(inspection([inspectTrack("en"), inspectTrack("cs")], [])); });
    await flush();
    expect(techRow("Audio")!.textContent).toContain("English, Czech");
    expect(techRow("Audio")!.querySelector(".tag.verified")!.textContent).toContain("from the file");
    expect(techRow("Audio")!.querySelector(".tag.verified")!.getAttribute("title")).toBe("Read from the file itself, not from its name");

    click(host.querySelector(".split-button-toggle"));
    expect([...chosenRow()!.querySelectorAll(".lang-badge")].map((badge) => badge.textContent)).toEqual(["CZ"]);
    expect(chosenRow()!.textContent).not.toContain("English");
  });

  it("aborts the previous read, reads the new version and ignores the late answer", async () => {
    const first = addon("a1", "Film.720p.CZ.mkv", 1_000);
    const second = addon("a2", "Film.1080p.EN.mkv", 2_000);
    const firstRead = deferred<Inspection>();
    const secondRead = deferred<Inspection>();
    const signals: AbortSignal[] = [];
    const inspect = vi.fn((stream: Stream, signal: AbortSignal) => {
      signals.push(signal);
      return stream.sourceId === first.sourceId ? firstRead.promise : secondRead.promise;
    });
    render({ sources: [first, second], initialSource: first, inspect });
    await flush();
    expect(signals).toHaveLength(1);

    click(host.querySelector(".split-button-toggle"));
    click(pickerRows().find((row) => row.textContent?.includes("1080p")) ?? null);
    expect(signals).toHaveLength(2);
    expect(signals[0]!.aborted).toBe(true);
    expect(inspect.mock.calls[1]![0]).toBe(second);

    await act(async () => { secondRead.resolve(inspection([inspectTrack("en")], [])); });
    await flush();
    expect(techRow("Audio")!.textContent).toContain("English");

    await act(async () => { firstRead.resolve(inspection([inspectTrack("cs")], [])); });
    await flush();
    expect(techRow("Audio")!.textContent).toContain("English");
    expect(techRow("Audio")!.textContent).not.toContain("Czech");
  });

  it("never reads local copies, media-server versions, torrents, uncached debrid links or without a reader", async () => {
    const inspect = vi.fn((_stream: Stream, _signal: AbortSignal) => Promise.resolve(inspection([], [])));
    const skipped = [
      local("films/Heat.mkv", "Heat.mkv"),
      remote("media", "Media server"),
      addon("torrent", "Torrent", 1),
      addon("debrid", "[RD download] Torrentio", 1),
    ];
    skipped[2] = { ...skipped[2]!, kind: "torrent" };
    for (const source of skipped) {
      render({ identityKey: source.sourceId, sources: [source], inspect });
      await flush();
    }
    expect(inspect).not.toHaveBeenCalled();

    render({ identityKey: "no-reader", sources: [addon("plain", "Film.CZ.1080p.mkv", 1)] });
    await flush();
    expect(inspect).not.toHaveBeenCalled();
  });

  it("marks a read file whose tracks name no language, and fills sound and picture from it", async () => {
    const inspect = vi.fn((_stream: Stream, _signal: AbortSignal) => Promise.resolve({
      video: { codec: "mpeg4", width: 720, height: 576 },
      audioTracks: [{ index: 0, codec: "mp3", channels: 2 }],
      subtitleTracks: [],
    } satisfies Inspection));
    render({ sources: [addon("a1", "Film.2013.CZ.EN.avi", 1)], inspect });
    await flush();
    const audio = techRow("Audio")!;
    expect(audio.textContent).toContain("Czech, English");
    expect(audio.querySelector(".note")!.textContent).toBe("language not stated in the file");
    expect([...audio.querySelectorAll(".tag")].map((tag) => tag.textContent)).toEqual(["MP3 2.0"]);
    expect(audio.querySelector(".tag.verified")).toBeNull();
    expect(techRow("Video")!.textContent).toBe("576p");
  });

  it("falls back silently to the listing when the read fails", async () => {
    const inspect = vi.fn((_stream: Stream, _signal: AbortSignal) => Promise.reject(new Error("offline")));
    render({ sources: [addon("a1", "Film.CZ.1080p.mkv", 1)], inspect });
    await flush();
    expect(techRow("Audio")!.textContent).toContain("Czech");
    expect(techRow("Audio")!.textContent).not.toContain("reading the tracks…");
    expect(techRow("Audio")!.querySelector(".tag.verified")).toBeNull();
  });

  it("marks a claimed preferred language that the file does not contain", async () => {
    const inspect = vi.fn((_stream: Stream, _signal: AbortSignal) =>
      Promise.resolve(inspection([inspectTrack("en")], [])));
    render({
      sources: [addon("a1", "Film.2020.CZ.EN.1080p.mkv", 1)],
      preferredLanguage: "cs",
      inspect,
    });
    await flush();
    expect(techRow("Audio")!.querySelector(".tag.missing")!.textContent).toBe("Czech missing");

    render({
      identityKey: "without-czech",
      sources: [addon("a2", "Film.2020.EN.1080p.mkv", 1)],
      preferredLanguage: "cs",
      inspect,
    });
    await flush();
    expect(techRow("Audio")!.querySelector(".tag.missing")).toBeNull();
  });

  it("shows a known empty subtitle answer and leaves untagged subtitles at today's rendering", async () => {
    const inspect = vi.fn((_stream: Stream, _signal: AbortSignal) => Promise.resolve(inspection([], [])));
    render({ sources: [addon("a1", "Film.CZ.1080p.mkv", 1)], inspect });
    await flush();
    expect(techRow("Subtitles")!.textContent).toBe("none in the file");
    expect(techRow("Subtitles")!.querySelector(".tag.verified")).toBeNull();

    inspect.mockImplementation((_stream: Stream, _signal: AbortSignal) =>
      Promise.resolve(inspection([], [inspectTrack()])));
    render({
      identityKey: "untagged-subtitles",
      sources: [{ ...addon("a2", "Film.CZ.1080p.mkv", 1), subtitleLanguages: ["en"] }],
      inspect,
    });
    await flush();
    expect(techRow("Subtitles")!.textContent).toBe("English");
    expect(techRow("Subtitles")!.textContent).not.toContain("none in the file");
    expect(techRow("Subtitles")!.querySelector(".tag.verified")).toBeNull();

    inspect.mockImplementation((_stream: Stream, _signal: AbortSignal) =>
      Promise.resolve(inspection([], [inspectTrack("de")])));
    render({
      identityKey: "probed-subtitles",
      sources: [addon("a3", "Film.CZ.1080p.mkv", 1)],
      inspect,
    });
    await flush();
    expect(techRow("Subtitles")!.textContent).toContain("German");
    expect(techRow("Subtitles")!.querySelector(".tag.verified")).not.toBeNull();
  });
});

describe("LibraryTitleDetail source box keeps its shape", () => {
  it("draws every row at once, pulsing where the file is still being read", async () => {
    let finish!: () => void;
    const inspect = vi.fn(() => new Promise<never>((_, reject) => { finish = () => reject(new Error("gone")); }));
    render({ sources: [addon("a1", "Heat.mkv", 2_000)], inspect });
    const terms = [...host.querySelectorAll(".detail-tech dt")].map((term) => term.textContent);
    expect(terms).toEqual(["Source", "Video", "Audio", "Subtitles", "File"]);
    expect(host.querySelectorAll(".detail-tech .tech-loading").length).toBeGreaterThan(0);
    await act(async () => { finish(); });
    // A read that fails leaves the same rows, now with a dash where nothing is known.
    expect([...host.querySelectorAll(".detail-tech dt")].map((term) => term.textContent)).toEqual(terms);
    expect(host.querySelector(".detail-tech .tech-loading")).toBeNull();
  });
});

describe("LibraryTitleDetail saved position while the caller catches up", () => {
  it("keeps the bar for a moment the caller still names the previous version, and drops it when told", () => {
    const sources = [remote("s1", "1080p", 1)];
    render({ sources, progress: { position: 600, duration: 3600, sourceKey: key("s1") } });
    expect(saved()).not.toBeNull();
    // The caller has not caught up with the row on screen yet: the bar stays instead of blinking.
    render({ sources, progress: { position: 600, duration: 3600, sourceKey: key("other") } });
    expect(saved()).not.toBeNull();
    // No position at all is an answer, and the bar goes.
    render({ sources });
    expect(saved()).toBeNull();
  });

  it("shows a watched title as watched on its icon, not only to screen readers", () => {
    const watchedIcon = () => [...host.querySelectorAll<HTMLButtonElement>("button.detail-icon")]
      .find((button) => button.textContent?.includes("Watched"))!;
    render({ watched: true, onToggleWatched: vi.fn() });
    expect(watchedIcon().classList.contains("on")).toBe(true);
    render({ watched: false, onToggleWatched: vi.fn() });
    expect(watchedIcon().classList.contains("on")).toBe(false);
  });
});


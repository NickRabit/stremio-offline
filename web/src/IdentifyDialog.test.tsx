import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IdentifyDialog } from "./IdentifyDialog";
import { setLocale } from "./i18n";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn>;
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const identity = {
  path: "Father Ted",
  key: "Father Ted",
  file: false,
  label: "Father Ted",
  kind: "series" as const,
  parsed: { title: "Father Ted", query: "Father Ted", year: 1995 },
  match: "unmatched" as const,
  suggestion: { type: "series", id: "tt0111958", name: "Father Ted", year: 1995, score: 92 },
};

const episodeIdentity = {
  ...identity,
  path: "Father Ted/dil.mkv",
  file: true,
  label: "dil.mkv",
  parsed: { title: "Father Ted", query: "Father Ted", year: 1995, season: 1, episode: 2 },
  suggestion: undefined,
};

const seriesMeta = {
  id: "tt0111958", type: "series", name: "Father Ted",
  videos: [
    { season: 1, episode: 1, name: "Good Luck" },
    { season: 1, episode: 2, name: "Entertaining Father Stone" },
  ],
};

describe("IdentifyDialog", () => {
  it("prefills series kind and searches", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes("/api/library/identity")) return Promise.resolve(json(identity));
      if (String(url).includes("/api/library/search")) return Promise.resolve(json({
        items: [{ id: "tt0111958", type: "series", name: "Father Ted", releaseInfo: "1995", source: "cinemeta" }],
        total: 1,
      }));
      return Promise.resolve(json({}));
    });
    await act(async () => { root.render(<IdentifyDialog path="Father Ted" onClose={() => undefined} onApplied={() => undefined}/>); });
    await act(async () => { await Promise.resolve(); });
    expect(host.querySelector("input")?.value).toBe("Father Ted");
    expect(host.textContent).toContain("Series");
    expect(host.textContent).toContain("Father Ted");
    expect(host.querySelector(".identify-results small")?.textContent, "the kind is a word of the interface, not the addon's type").toBe("1995 · Series · Cinemeta");
    const searchCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/api/library/search"));
    expect(String(searchCall?.[0])).toContain("type=series");
  });

  it("applies the picked title", async () => {
    const onApplied = vi.fn();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).includes("/api/library/identity")) return Promise.resolve(json(identity));
      if (String(url).includes("/api/library/search")) return Promise.resolve(json({
        items: [{ id: "tt0111958", type: "series", name: "Father Ted", releaseInfo: "1995", source: "cinemeta" }],
        total: 1,
      }));
      if (String(url).includes("/api/library/match")) return Promise.resolve(json({ key: "Father Ted", type: "series", id: "tt0111958" }));
      return Promise.resolve(json({}));
    });
    await act(async () => { root.render(<IdentifyDialog path="Father Ted" onClose={() => undefined} onApplied={onApplied}/>); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const apply = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Use this title"));
    expect(apply).toBeTruthy();
    await act(async () => { apply!.click(); });
    await act(async () => { await Promise.resolve(); });
    const matchCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/api/library/match"));
    expect(matchCall?.[1]).toMatchObject({ method: "POST" });
    expect(JSON.parse(String((matchCall?.[1] as RequestInit).body))).toMatchObject({ path: "Father Ted", id: "tt0111958", type: "series" });
    expect(onApplied).toHaveBeenCalled();
  });

  it("binds one file to a chosen episode", async () => {
    const onApplied = vi.fn();
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes("/api/library/identity")) return Promise.resolve(json(episodeIdentity));
      if (String(url).includes("/api/library/search")) return Promise.resolve(json({
        items: [{ id: "tt0111958", type: "series", name: "Father Ted", releaseInfo: "1995", source: "cinemeta" }],
        total: 1,
      }));
      if (String(url).includes("/api/meta/")) return Promise.resolve(json(seriesMeta));
      if (String(url).includes("/api/library/match")) return Promise.resolve(json({ key: "Father Ted/dil.mkv", type: "series", id: "tt0111958" }));
      return Promise.resolve(json({}));
    });
    await act(async () => { root.render(<IdentifyDialog path="Father Ted/dil.mkv" onClose={() => undefined} onApplied={onApplied}/>); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    // Nothing is preselected without a suggestion: the user picks the title first.
    expect(host.querySelector(".identify-results button.selected")).toBeNull();
    const hit = [...host.querySelectorAll(".identify-results button")][0] as HTMLButtonElement;
    await act(async () => { hit.click(); });
    const onlyThisFile = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("This file only"));
    await act(async () => { onlyThisFile!.click(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const episodeSelect = [...host.querySelectorAll("select")].at(-1)!;
    expect(episodeSelect.textContent).toContain("Entertaining Father Stone");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(episodeSelect, "2");
      episodeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const apply = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Use this title"));
    await act(async () => { apply!.click(); });
    await act(async () => { await Promise.resolve(); });
    const matchCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/api/library/match"));
    expect(JSON.parse(String((matchCall?.[1] as RequestInit).body)))
      .toMatchObject({ path: "Father Ted/dil.mkv", id: "tt0111958", scope: "file", season: 1, episode: 2 });
    expect(onApplied).toHaveBeenCalled();
  });

  it("shows the locked hint when the title was unmatched", async () => {
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes("/api/library/identity")) return Promise.resolve(json({ ...identity, match: "rejected" }));
      if (String(url).includes("/api/library/search")) return Promise.resolve(json({ items: [], total: 0 }));
      return Promise.resolve(json({}));
    });
    await act(async () => { root.render(<IdentifyDialog path="Father Ted" onClose={() => undefined} onApplied={() => undefined}/>); });
    await act(async () => { await Promise.resolve(); });
    expect(host.textContent).toContain("excluded from matching");
  });

  it("queues one catalogue match for several selected items", async () => {
    const onApplied = vi.fn();
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes("/api/library/identity")) return Promise.resolve(json(identity));
      if (String(url).includes("/api/library/search")) return Promise.resolve(json({
        items: [{ id: "tt0111958", type: "series", name: "Father Ted", releaseInfo: "1995", source: "cinemeta" }],
        total: 1,
      }));
      if (String(url).includes("/api/library/ops")) return Promise.resolve(json({ id: "job-1" }, 202));
      return Promise.resolve(json({}));
    });
    await act(async () => { root.render(<IdentifyDialog path="Father Ted" paths={["Father Ted", "Other"]} onClose={() => undefined} onApplied={onApplied}/>); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { [...host.querySelectorAll(".identify-results button")][0]!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await act(async () => { [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Use this title"))!.click(); });
    await act(async () => { await Promise.resolve(); });
    const post = fetchMock.mock.calls.find((call) => String(call[0]).includes("/api/library/ops"));
    expect(JSON.parse(String((post?.[1] as RequestInit).body))).toEqual({ op: "match", items: ["Father Ted", "Other"], id: "tt0111958", type: "series" });
    expect(onApplied).toHaveBeenCalled();
  });
});

/** The card used to scroll while the result list inside it scrolled too, so the wheel moved
 *  the list and then jolted the card. One scroll region, with the head and the action outside
 *  it. */
it("keeps the head and the action outside the one scrolling region", async () => {
  fetchMock.mockImplementation((url: string) => {
    if (String(url).includes("/api/library/identity")) return Promise.resolve(json(identity));
    if (String(url).includes("/api/library/search")) return Promise.resolve(json({
      items: [{ id: "tt0111958", type: "series", name: "Father Ted", releaseInfo: "1995", source: "cinemeta" }],
      total: 1,
    }));
    return Promise.resolve(json({}));
  });
  await act(async () => { root.render(<IdentifyDialog path="Father Ted" onClose={() => undefined} onApplied={() => undefined}/>); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });

  const card = host.querySelector(".identify-card")!;
  const body = host.querySelector(".dialog-body")!;
  expect(card.classList.contains("dialog-split")).toBe(true);
  expect(body.querySelector(".identify-results"), "the results scroll with the rest, not on their own").toBeTruthy();
  expect(body.querySelector(".identify-head"), "the head is pinned outside the scroller").toBeNull();
  const apply = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Use this title"))!;
  expect(apply.closest(".dialog-foot"), "the action is pinned outside the scroller").toBeTruthy();
  expect(apply.closest(".dialog-body")).toBeNull();
});

/** The on-screen keyboard shrinks the visual viewport, not the layout one. Sized against the
 *  layout viewport the sheet ran off the phone's screen, taking the search button and the
 *  results with it, and nothing scrolled them back. */
it("sizes the overlay to the part of the screen the keyboard leaves", async () => {
  const listeners: Record<string, () => void> = {};
  const viewport = {
    height: 780,
    offsetTop: 0,
    addEventListener: (event: string, handler: () => void) => { listeners[event] = handler; },
    removeEventListener: (event: string) => { delete listeners[event]; },
  };
  vi.stubGlobal("visualViewport", viewport);
  fetchMock.mockImplementation((url: string) =>
    Promise.resolve(json(String(url).includes("/api/library/identity") ? identity : { items: [], total: 0 })));
  await act(async () => { root.render(<IdentifyDialog path="Father Ted" onClose={() => undefined} onApplied={() => undefined}/>); });

  const overlay = host.querySelector<HTMLElement>(".identify-overlay")!;
  expect(overlay.style.getPropertyValue("--dialog-viewport-height")).toBe("780px");
  viewport.height = 340;
  viewport.offsetTop = 60;
  act(() => listeners.resize());
  expect(overlay.style.getPropertyValue("--dialog-viewport-height")).toBe("340px");
  expect(overlay.style.getPropertyValue("--dialog-viewport-top")).toBe("60px");
});

/** The keyboard hides the very results the search is about to load. */
it("drops focus when the search is submitted", async () => {
  fetchMock.mockImplementation((url: string) =>
    Promise.resolve(json(String(url).includes("/api/library/identity") ? identity : { items: [], total: 0 })));
  await act(async () => { root.render(<IdentifyDialog path="Father Ted" onClose={() => undefined} onApplied={() => undefined}/>); });
  const input = host.querySelector<HTMLInputElement>(".dialog-body input")!;
  input.focus();
  expect(document.activeElement).toBe(input);
  const form = host.querySelector<HTMLFormElement>("form")!;
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(document.activeElement).not.toBe(input);
});

it("shows the trusted result promptly, names its source and selects nothing on its own", async () => {
  fetchMock.mockImplementation((url: string) => {
    if (String(url).includes("/api/library/identity")) return Promise.resolve(json({ ...identity, suggestion: undefined }));
    if (String(url).includes("/api/library/search")) return Promise.resolve(json({
      items: [{ id: "tmdb:1396", type: "series", name: "Father Ted", releaseInfo: "1995", source: "tmdb" }],
      total: 1,
    }));
    return Promise.resolve(json({}));
  });
  await act(async () => { root.render(<IdentifyDialog path="Father Ted" onClose={() => undefined} onApplied={() => undefined}/>); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });

  const row = host.querySelector(".identify-results button")!;
  expect(row.textContent).toContain("Father Ted");
  expect(row.textContent).toContain("TMDB"); // the row says which provider offered it
  expect(host.querySelector(".identify-results button.selected")).toBeNull();
  const apply = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Use this title")) as HTMLButtonElement;
  expect(apply.disabled).toBe(true); // a listed title is not a chosen one
});

it("widens to the catalogue addons only when that is asked for", async () => {
  fetchMock.mockImplementation((url: string) => {
    if (String(url).includes("/api/library/identity")) return Promise.resolve(json({ ...identity, suggestion: undefined }));
    if (String(url).includes("/api/library/search")) return Promise.resolve(json({
      items: [{ id: "tt0111958", type: "series", name: "Father Ted", releaseInfo: "1995", source: "cinemeta" }],
      total: 1,
    }));
    if (String(url).includes("/api/search")) return Promise.resolve(json({
      items: [{ id: "kitsu:1", type: "series", name: "Father Ted", releaseInfo: "1995" }],
      hasMore: false, cursor: "", sources: 1,
    }));
    return Promise.resolve(json({}));
  });
  await act(async () => { root.render(<IdentifyDialog path="Father Ted" onClose={() => undefined} onApplied={() => undefined}/>); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/api/search"))).toBe(false);

  const wider = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Search other addons"))!;
  await act(async () => { wider.click(); });
  await act(async () => { await Promise.resolve(); });

  const call = fetchMock.mock.calls.find((entry) => String(entry[0]).includes("/api/search"));
  expect(String(call?.[0])).toContain("query=Father+Ted");
  expect(host.textContent).toContain("Father Ted");
  expect(host.textContent).toContain("Addon");
});

it("searches with the title, year and type the user entered", async () => {
  fetchMock.mockImplementation((url: string) => {
    if (String(url).includes("/api/library/identity")) return Promise.resolve(json(identity));
    if (String(url).includes("/api/library/search")) return Promise.resolve(json({ items: [], total: 0 }));
    return Promise.resolve(json({}));
  });
  await act(async () => { root.render(<IdentifyDialog path="Father Ted" onClose={() => undefined} onApplied={() => undefined}/>); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });

  const inputs = [...host.querySelectorAll<HTMLInputElement>(".dialog-body input")];
  const yearInput = inputs.find((input) => input.inputMode === "numeric")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(yearInput, "1996");
    yearInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const form = host.querySelector<HTMLFormElement>("form")!;
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await act(async () => { await Promise.resolve(); });

  const calls = fetchMock.mock.calls.filter((entry) => String(entry[0]).includes("/api/library/search"));
  expect(String(calls.at(-1)?.[0])).toContain("year=1996");
  expect(String(calls.at(-1)?.[0])).toContain("type=series");
});

it("offers the addon search even when the trusted providers return no rows", async () => {
  fetchMock.mockImplementation((url: string) => {
    if (String(url).includes("/api/library/identity")) return Promise.resolve(json(identity));
    if (String(url).includes("/api/library/search")) return Promise.resolve(json({ items: [], total: 0 }));
    if (String(url).includes("/api/search")) return Promise.resolve(json({ items: [], hasMore: false, cursor: "", sources: 0 }));
    return Promise.resolve(json({}));
  });
  await act(async () => { root.render(<IdentifyDialog path="Father Ted" onClose={() => undefined} onApplied={() => undefined}/>); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });

  const wider = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Search other addons"));
  expect(wider).toBeTruthy();
  await act(async () => { wider!.click(); });
  await act(async () => { await Promise.resolve(); });
  expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/api/search"))).toBe(true);
});

it("cancelling reports a cancel and never the applied callback", async () => {
  const onClose = vi.fn();
  const onApplied = vi.fn();
  fetchMock.mockImplementation((url: string) =>
    Promise.resolve(json(String(url).includes("/api/library/identity") ? identity : { items: [], total: 0 })));
  await act(async () => { root.render(<IdentifyDialog path="Father Ted" onClose={onClose} onApplied={onApplied}/>); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });

  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onApplied).not.toHaveBeenCalled();
  expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/api/library/match"))).toBe(false);
});

describe("IdentifyDialog when the server refuses", () => {
  it("stays open until the title is written, and shows a refusal", async () => {
    let answer = (_response: Response) => {};
    fetchMock.mockImplementation((url: string) => {
      if (String(url).includes("/api/library/identity")) return Promise.resolve(json(identity));
      if (String(url).includes("/api/library/match")) return new Promise<Response>((done) => { answer = done; });
      return Promise.resolve(json({ items: [{ id: "tt0111958", type: "series", name: "Father Ted", source: "cinemeta" }], total: 1 }));
    });
    const onClose = vi.fn();
    await act(async () => { root.render(<IdentifyDialog path="Father Ted" onClose={onClose} onApplied={vi.fn()}/>); });
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
    await act(async () => { host.querySelector<HTMLButtonElement>(".dialog-foot .primary")!.click(); });
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    await act(async () => { host.querySelector<HTMLElement>(".identify-overlay")!.click(); });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => { answer(json({ error: "The library is read-only." }, 409)); await new Promise((done) => setTimeout(done, 0)); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("The library is read-only.");
  });

  it("does not say nothing was found when the search failed", async () => {
    fetchMock.mockImplementation((url: string) => Promise.resolve(String(url).includes("/api/library/identity")
      ? json(identity) : json({ error: "The server is not answering." }, 502)));
    await act(async () => { root.render(<IdentifyDialog path="Father Ted" onClose={() => undefined} onApplied={() => undefined}/>); });
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("The server is not answering.");
    expect(host.querySelectorAll(".dialog-body .identify-hint")).toHaveLength(0);
  });
});

it("searches the other addons for the title typed now", async () => {
  fetchMock.mockImplementation((url: string) => Promise.resolve(json(String(url).includes("/api/library/identity") ? identity
    : { items: [], total: 0, hasMore: false, cursor: "", sources: 0 })));
  await act(async () => { root.render(<IdentifyDialog path="Father Ted" onClose={() => undefined} onApplied={() => undefined}/>); });
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  const titleInput = host.querySelector<HTMLInputElement>(".dialog-body input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(titleInput, "Black Books");
    titleInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Search other addons"))!.click(); });
  const call = fetchMock.mock.calls.find((entry) => String(entry[0]).includes("/api/search"));
  expect(String(call?.[0])).toContain("query=Black+Books+1995");
});

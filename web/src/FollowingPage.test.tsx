import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { FollowingPage } from "./FollowingPage";
import { readPlace, showPlace } from "./page-places";
import { setLocale } from "./i18n";
import type { FollowView } from "./types";

class RecordingIntersectionObserver {
  static instances: RecordingIntersectionObserver[] = [];

  readonly root: Element | Document | null;
  readonly rootMargin: string;
  readonly elements = new Set<Element>();

  constructor(readonly callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.root = options?.root ?? null;
    this.rootMargin = options?.rootMargin ?? "0px";
    RecordingIntersectionObserver.instances.push(this);
  }

  observe(element: Element) { this.elements.add(element); }
  unobserve(element: Element) { this.elements.delete(element); }
  disconnect() { this.elements.clear(); }
  takeRecords(): IntersectionObserverEntry[] { return []; }
}

const downloads = { queued: 0, waiting: 0, completed: 0, skipped: 0, attention: 0 };
const follow = (overrides: Partial<FollowView>): FollowView => ({
  id: "f1", ownerUserId: "u1", type: "series", metaId: "tt1", name: "Show",
  createdAt: "2024-01-01T00:00:00.000Z", updatedAt: "2024-01-01T00:00:00.000Z",
  enabled: true, revision: 1, nextCheckAt: "2024-01-02T00:00:00.000Z", failures: 0,
  episodeCount: 0, downloads: { ...downloads },
  ...overrides,
});

/** A release is a calendar date: the local day the test means, as the server would send it. */
const localDay = (value: Date) => `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn>;
let root: Root;
let host: HTMLDivElement;

/** A screen of the given width answering min-/max-width queries the way a browser would. */
const stubMatchMedia = (width: number) => vi.stubGlobal("matchMedia", (query: string) => ({
  matches: (() => {
    const bound = Number(/(\d+)px/.exec(query)?.[1] ?? 0);
    return query.includes("max-width") ? width <= bound : width >= bound;
  })(), media: query, onchange: null,
  addEventListener: () => undefined, removeEventListener: () => undefined,
  addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
}));

const render = async (follows: FollowView[], over: Partial<Parameters<typeof FollowingPage>[0]> = {}) => {
  await act(async () => {
    root.render(<FollowingPage follows={follows} newEpisodes={[]} libraries={[]}
      shape="poster" onToggleShape={() => undefined} onChanged={() => undefined} onOpenSeries={() => undefined} onNotify={() => undefined} {...over}/>);
  });
};

const clickTab = async (label: string) => {
  const tab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((item) => item.textContent === label)!;
  await act(async () => { tab.click(); await Promise.resolve(); await Promise.resolve(); });
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  stubMatchMedia(1280);
  fetchMock = vi.fn().mockResolvedValue(json({ items: [] }));
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
});

afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("FollowingPage", () => {
  it("offers another try when the calendar or the activity could not be read", async () => {
    fetchMock.mockImplementation(async () => json({ error: "away" }, 500));
    await render([]);
    for (const [tab, back] of [["Calendar", { items: [], undated: [] }], ["Activity", { items: [] }]] as const) {
      fetchMock.mockImplementation(async () => json({ error: "away" }, 500));
      await clickTab(tab);
      await vi.waitFor(() => expect(host.querySelector(".empty h3")?.textContent).toBe("These titles could not be loaded."));
      fetchMock.mockImplementation(async () => json(back));
      await act(async () => { host.querySelector<HTMLButtonElement>(".empty button")!.click(); });
      await vi.waitFor(() => expect(host.querySelector(".empty")).toBeNull());
    }
  });

  it("claims nothing is followed only once the list was read", async () => {
    const onRetry = vi.fn();
    await render([], { read: "pending", onRetry });
    expect(host.querySelector(".loading")).not.toBeNull();
    await render([], { read: "failed", onRetry });
    expect(host.querySelector(".empty h3")!.textContent).toBe("These titles could not be loaded.");
    await act(async () => { host.querySelector<HTMLButtonElement>(".empty button")!.click(); });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("keeps the shared shape toggle available when the overview is empty", async () => {
    const onToggleShape = vi.fn();
    await render([], { onToggleShape });
    const toggle = host.querySelector<HTMLButtonElement>(".shape-toggle")!;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await act(async () => { toggle.click(); });
    expect(onToggleShape).toHaveBeenCalledTimes(1);
  });

  it("renders the three tabs and switches them with the arrow keys", async () => {
    await render([]);
    const tabs = host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect([...tabs].map((tab) => tab.textContent)).toEqual(["Overview", "Calendar", "Activity"]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");

    await act(async () => { tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(host.querySelector<HTMLButtonElement>('[role="tab"]')!.getAttribute("aria-selected")).toBe("false");
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector('[role="tabpanel"]')!.getAttribute("aria-labelledby")).toBe("following-tab-calendar");
  });

  it("moves to the first and last tabs with Home and End", async () => {
    await render([]);
    const tabs = host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    await act(async () => {
      tabs[0].focus();
      tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(tabs[2].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[2]);
    expect(tabs[2].tabIndex).toBe(0);
    expect([...tabs].filter((tab) => tab.tabIndex === 0)).toHaveLength(1);

    await act(async () => {
      tabs[2].dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[0]);
    expect(tabs[0].tabIndex).toBe(0);
  });

  it("puts a follow that needs attention first in the overview", async () => {
    await render([
      follow({ id: "b", name: "Beta" }),
      follow({ id: "a", name: "Alpha", downloads: { ...downloads, attention: 2 } }),
    ]);
    expect([...host.querySelectorAll(".following-grid .browse-item strong")].map((node) => node.textContent)).toEqual(["Alpha", "Beta"]);
    expect(host.querySelector(".following-chip.attention")!.textContent).toBe("2 to resolve");
  });

  it("keeps the overview tiles and their actions in both shapes", async () => {
    const onToggleShape = vi.fn();
    for (const shape of ["poster", "wide"] as const) {
      // A fresh tree per shape: the tile keeps its name, its chips and its open action.
      fetchMock.mockImplementation(async () => json({ episodes: [], items: [] }));
      act(() => root.unmount());
      root = createRoot(host);
      await render([follow({ id: "a", name: "Alpha", downloads: { ...downloads, attention: 2 } })], { shape, onToggleShape });
      const grid = host.querySelector(".following-grid")!;
      expect(grid.classList.contains("browse-grid")).toBe(true);
      expect(grid.classList.contains(`tile-shape-${shape}`)).toBe(true);
      expect(grid.querySelector(".browse-art")).not.toBeNull();
      expect(grid.querySelector(".following-chip.attention")!.textContent).toBe("2 to resolve");
      const toggle = host.querySelector<HTMLButtonElement>(".shape-toggle")!;
      expect(toggle.getAttribute("aria-pressed")).toBe(shape === "wide" ? "true" : "false");
      await act(async () => { toggle.click(); });
      const tile = grid.querySelector<HTMLButtonElement>(".browse-item")!;
      expect(tile.textContent).toContain("Alpha");
      await act(async () => { tile.click(); await Promise.resolve(); });
      expect(host.querySelector(".identify-overlay"), `the ${shape} tile opens the follow dialog`).not.toBeNull();
    }
    expect(onToggleShape).toHaveBeenCalledTimes(2);
  });

  it("lists the new episodes at the top of the overview and opens the series", async () => {
    const onOpenSeries = vi.fn();
    const episode = { followId: "f1", type: "series", metaId: "tt1", name: "Show", videoId: "v1", season: 2, episode: 4, title: "Finale", released: "2024-02-01T00:00:00.000Z" };
    await render([follow({})], { newEpisodes: [episode], onOpenSeries });
    const section = host.querySelector<HTMLElement>(".following-new-episodes")!;
    expect(section).toBeTruthy();
    expect(section.querySelector("h3")!.textContent).toBe("New episodes");
    const card = section.querySelector<HTMLButtonElement>(".browse-item")!;
    expect(card.textContent).toContain("S02E04 · Finale");
    await act(async () => { card.click(); });
    expect(onOpenSeries).toHaveBeenCalledWith({ type: "series", id: "tt1", name: "Show", poster: undefined, season: 2, episode: 4 });
  });

  it("observes a new episode picture inside the following page provider", async () => {
    RecordingIntersectionObserver.instances = [];
    vi.stubGlobal("IntersectionObserver", RecordingIntersectionObserver);
    const episode = {
      followId: "f1", type: "series", metaId: "tt1", name: "Show", videoId: "v1", season: 2, episode: 4,
      title: "Finale", released: "2024-02-01T00:00:00.000Z", poster: "/new-episode.jpg",
    };
    await render([follow({})], { newEpisodes: [episode] });
    const picture = host.querySelector<HTMLImageElement>(".following-new-episodes img")!;
    expect(picture.getAttribute("src")).toBe("/new-episode.jpg");
    expect(picture.getAttribute("loading")).toBe("lazy");
    expect(picture.getAttribute("decoding")).toBe("async");
    expect(RecordingIntersectionObserver.instances.some((observer) => observer.elements.has(picture))).toBe(true);
  });

  it("hides the new-episodes section when nothing is new", async () => {
    await render([follow({})]);
    expect(host.querySelector(".following-new-episodes")).toBeNull();
  });

  it("keeps the calendar and its month under a title, and reads it again on the way back", async () => {
    const asked = () => fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/follows/calendar"));
    await render([]);
    await clickTab("Calendar");
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Next month"]')!.click(); });
    const month = host.querySelector('[aria-label="Next month"]')!.closest(".following-calendar-head, header, div")!.parentElement!.textContent;
    const before = asked().length;
    await render([], { covered: true });
    expect(asked()).toHaveLength(before);
    await render([]);
    expect(asked()).toHaveLength(before + 1);
    expect(host.querySelector('[aria-label="Next month"]')!.closest(".following-calendar-head, header, div")!.parentElement!.textContent).toBe(month);
  });

  it("takes the calendar and its month back when Forward returns to the page", async () => {
    fetchMock.mockImplementation(async (url: string) => json(String(url).includes("calendar-feed") ? { token: null } : { items: [], undated: [] }));
    await render([]);
    await clickTab("Calendar");
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Next month"]')!.click(); });
    await vi.waitFor(() => expect(host.querySelector(".following-panel")!.textContent).not.toContain("Loading"));
    const month = host.querySelector(".following-panel")!.textContent;
    const place = readPlace();
    await act(async () => { root.render(null); });
    await render([]);
    await act(async () => { showPlace(place); });
    await vi.waitFor(() => expect(host.querySelector(".following-panel")!.textContent).toBe(month));
  });

  it("does not call another month empty before it was read, and keeps the rows of this one when a re-read fails", async () => {
    const today = localDay(new Date());
    const rows = { items: [{ followId: "f1", type: "series", metaId: "tt1", name: "Show", videoId: "v1", season: 1, episode: 2, title: "Pilot", released: `${today}T12:00:00.000Z`, state: "released" }], undated: [] };
    let calendar: () => Promise<Response> = async () => json(rows);
    fetchMock.mockImplementation((url: string) => /follows\/calendar\?/.test(String(url)) ? calendar() : Promise.resolve(json({ token: null })));
    const panel = () => host.querySelector(".following-day-panel")!.textContent!;
    await render([]);
    await clickTab("Calendar");
    await vi.waitFor(() => expect(panel()).toContain("Show"));

    calendar = async () => json({ error: "away" }, 500);
    await render([], { covered: true });
    await render([], { covered: false });
    await act(async () => { await Promise.resolve(); });
    expect(panel()).toContain("Show");
    expect(host.querySelector(".empty")).toBeNull();

    let land = (_: Response) => undefined as void;
    calendar = () => new Promise<Response>((resolve) => { land = resolve; });
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Next month"]')!.click(); });
    expect(panel()).toContain("Loading");
    await act(async () => { land(json({ items: [], undated: [] })); });
    await vi.waitFor(() => expect(panel()).not.toContain("Loading"));
  });

  it("never offers a new calendar link while it is not known whether one exists", async () => {
    fetchMock.mockImplementation(async (url: string) => String(url).includes("calendar-feed") ? json({ error: "away" }, 500) : json({ items: [], undated: [] }));
    await render([]);
    await clickTab("Calendar");
    const button = () => host.querySelector<HTMLButtonElement>(".following-feed button")!;
    await vi.waitFor(() => expect(button().textContent).toBe("Try again"));
    fetchMock.mockImplementation(async (url: string) => json(String(url).includes("calendar-feed") ? { token: "tok" } : { items: [], undated: [] }));
    await act(async () => { button().click(); });
    await vi.waitFor(() => expect(host.querySelector<HTMLInputElement>(".following-feed-url")?.value).toContain("tok"));
  });

  it("moves a month just turned to on its first episode, but keeps a day that was chosen", async () => {
    const next = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1);
    const later = localDay(new Date(next.getFullYear(), next.getMonth(), 9));
    fetchMock.mockImplementation(async (url: string) => String(url).includes("/api/follows/calendar")
      ? json({ items: [{ followId: "f1", type: "series", metaId: "tt1", name: "Show", videoId: "v1", season: 1, episode: 2, title: "Pilot", released: `${later}T12:00:00.000Z`, state: "released" }], undated: [] })
      : json({ items: [] }));
    const chosen = () => host.querySelector<HTMLButtonElement>('.following-day-hit[aria-pressed="true"]')!;
    await render([]);
    await clickTab("Calendar");
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Next month"]')!.click(); });
    const episodeDay = chosen().getAttribute("aria-label");
    const place = readPlace();
    const saved = { ...(place.get("following")!.value as { tab: string; month: number; day: string }), day: localDay(next) };
    await act(async () => { root.render(null); });
    await render([]);
    await act(async () => { showPlace(new Map([["following", { key: "", value: saved }]])); });
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
    expect(episodeDay).toContain("9");
    expect(chosen().getAttribute("aria-label")).not.toBe(episodeDay);
  });

  it("places an episode on its day in the month grid and lists it for the chosen day", async () => {
    fetchMock.mockImplementation(async (url: string) => String(url).includes("/api/follows/calendar")
      ? json({ items: [{ followId: "f1", type: "series", metaId: "tt1", name: "Show", videoId: "v1", season: 1, episode: 2, title: "Pilot", released: `${localDay(new Date())}T12:00:00.000Z`, state: "released" }], undated: [] })
      : json({ items: [] }));
    await render([]);
    await clickTab("Calendar");
    const today = host.querySelector(".following-day.today")!;
    const event = today.querySelector<HTMLButtonElement>(".following-event")!;
    expect(event.className).toContain("state-released");
    expect(event.textContent).toBe("ShowS01E02");
    expect(today.querySelector(".following-day-dots i.state-released"), "the narrow layout shows a dot").not.toBeNull();
    // Today is the chosen day when the calendar opens.
    const panel = host.querySelector(".following-day-panel")!;
    expect(panel.querySelector("h4")!.textContent).toMatch(/^Today · /);
    expect(panel.querySelector(".following-episode-copy small")!.textContent).toBe("S01E02 · Pilot");
    expect(panel.querySelector(".state-pill")!.textContent).toBe("Released");
  });

  it("puts an episode on the day its release date names, east of UTC as well", async () => {
    // The server keeps a date-only release as the last instant of that UTC day, and its
    // calendar feed files it under that UTC date; in Prague that instant is already tomorrow.
    process.env.TZ = "Europe/Prague";
    try {
      const day = localDay(new Date());
      fetchMock.mockImplementation(async (url: string) => String(url).includes("/api/follows/calendar")
        ? json({ items: [{ followId: "f1", type: "series", metaId: "tt1", name: "Show", videoId: "v1", season: 1, episode: 2, released: `${day}T23:59:59.999Z`, state: "released" }], undated: [] })
        : json({ items: [] }));
      await render([]);
      await clickTab("Calendar");
      expect(host.querySelector(".following-day.today .following-event")?.textContent).toBe("ShowS01E02");
    } finally {
      delete process.env.TZ;
    }
  });

  it("choosing another day lists that day's episodes", async () => {
    const other = new Date(); other.setDate(other.getDate() === 15 ? 16 : 15);
    fetchMock.mockImplementation(async (url: string) => String(url).includes("/api/follows/calendar")
      ? json({ items: [{ followId: "f1", type: "series", metaId: "tt1", name: "Show", videoId: "v1", season: 1, episode: 5, released: `${localDay(other)}T12:00:00.000Z`, state: "waiting" }], undated: [] })
      : json({ items: [] }));
    await render([]);
    await clickTab("Calendar");
    expect(host.querySelector(".following-day-panel .following-episode-row")).toBeNull();
    const day = [...host.querySelectorAll(".following-day.busy")][0]!;
    await act(async () => { day.querySelector<HTMLButtonElement>(".following-day-hit")!.click(); });
    expect(day.className).toContain("selected");
    expect(host.querySelector(".following-day-panel .state-pill")!.textContent).toBe("Waiting for a source");
  });

  it("a phone opens the calendar as a list grouped by day", async () => {
    stubMatchMedia(390);
    fetchMock.mockImplementation(async (url: string) => String(url).includes("/api/follows/calendar")
      ? json({ items: [{ followId: "f1", type: "series", metaId: "tt1", name: "Show", videoId: "v1", season: 1, episode: 2, title: "Pilot", released: `${localDay(new Date())}T12:00:00.000Z`, state: "waiting" }], undated: [] })
      : json({ items: [] }));
    await render([]);
    await clickTab("Calendar");
    expect(host.querySelector(".following-calendar"), "no month grid on a phone by default").toBeNull();
    const day = host.querySelector(".following-agenda-day.today")!;
    expect(day.querySelector(".following-agenda-date b")!.textContent).toBe(String(new Date().getDate()));
    expect(day.querySelector(".following-episode-copy small")!.textContent).toBe("S01E02 · Pilot");
    const month = [...host.querySelectorAll<HTMLButtonElement>(".following-cal-mode button")].find((button) => button.textContent === "Month")!;
    await act(async () => { month.click(); });
    expect(host.querySelector(".following-calendar")).not.toBeNull();
  });

  it("marks an uncertain date and lists undated episodes apart", async () => {
    fetchMock.mockImplementation(async (url: string) => String(url).includes("/api/follows/calendar")
      ? json({
          items: [{ followId: "f1", type: "series", metaId: "tt1", name: "Show", videoId: "v1", season: 1, episode: 2, released: new Date().toISOString(), state: "upcoming", dateUncertain: true }],
          undated: [{ followId: "f1", type: "series", metaId: "tt1", name: "Show", videoId: "v2", season: 1, episode: 3, state: "upcoming", dateUncertain: true }],
        })
      : json({ items: [] }));
    await render([]);
    await clickTab("Calendar");

    const event = host.querySelector<HTMLButtonElement>(".following-event")!;
    expect(event.querySelector("small")!.textContent).toBe("≈ S01E02");
    expect(event.getAttribute("title")).toBe("The exact date is not announced yet; this is the season's start.");

    const block = host.querySelector(".following-undated")!;
    expect(block.querySelector("h4")!.textContent).toBe("Date not announced");
    expect(block.querySelector(".following-episode-copy small")!.textContent).toBe("≈ S01E03");
  });

  it("retries a waiting episode from the activity tab", async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (!String(url).includes("/api/follows/activity")) return new Response(null, { status: 204 });
      void init;
      return json({ items: [{ followId: "f1", type: "series", metaId: "tt1", name: "Show", season: 1, episode: 2, state: "waiting", nextAttemptAt: "2030-01-01T00:00:00.000Z", updatedAt: "2024-01-01T00:00:00.000Z" }] });
    });
    await render([]);
    await clickTab("Activity");
    const retry = [...host.querySelectorAll<HTMLButtonElement>(".following-activity-row button")].find((button) => button.textContent === "Retry")!;
    await act(async () => { retry.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/follows/f1/episodes/1%3A2/retry")).toBe(true);
  });

  it("creates a calendar feed link and clears it again on revoke", async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (!String(url).includes("/api/follows/calendar-feed")) return json({ items: [] });
      if (init?.method === "POST") return json({ token: "tok123" });
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      return json({ token: null });
    });
    vi.stubGlobal("confirm", () => true);
    await render([]);
    await clickTab("Calendar");
    const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>(".following-feed button")].find((item) => item.textContent === label);

    await act(async () => { button("Subscribe in a calendar app…")!.click(); await Promise.resolve(); await Promise.resolve(); });
    const input = host.querySelector<HTMLInputElement>(".following-feed-url")!;
    expect(input.value).toBe(`${window.location.origin}/calendar/tok123.ics`);
    expect(input.readOnly).toBe(true);
    expect(host.querySelector<HTMLAnchorElement>(".following-feed a")!.getAttribute("href")).toBe(`webcal://${window.location.host}/calendar/tok123.ics`);

    await act(async () => { button("Revoke link")!.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(host.querySelector(".following-feed-url")).toBeNull();
    expect(button("Subscribe in a calendar app…")).toBeTruthy();
  });
});

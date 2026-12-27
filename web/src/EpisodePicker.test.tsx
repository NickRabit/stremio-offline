import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EpisodeCard, EpisodePicker, episodePickerSeason, type PickerEpisode } from "./EpisodePicker";
import type { EpisodeRating } from "./episode-ratings";
import { setLocale, t } from "./i18n";
import { BROKEN_RETRY_MS } from "./settings-ui";

const episodes: PickerEpisode[] = [
  { key: "/show/special.mkv", season: 0, episode: 1, title: "Special" },
  { key: "/show/s01e01.mkv", season: 1, episode: 1, title: "First" },
  { key: "/show/s02e01.mkv", season: 2, episode: 1, title: "Second season" },
];

function Harness({ selected = null, onPick = vi.fn(), ratings, seasonPosters, cards = false, rows = episodes }: {
  selected?: string | null;
  onPick?: (key: string) => void;
  ratings?: ReadonlyMap<string, EpisodeRating>;
  seasonPosters?: ReadonlyMap<number, string>;
  cards?: boolean;
  rows?: PickerEpisode[];
}) {
  const [selectedKey, setSelectedKey] = useState(selected);
  const [season, setSeason] = useState<number | null>(null);
  return <EpisodePicker
    episodes={rows}
    selectedKey={selectedKey}
    onPick={(key) => { onPick(key); setSelectedKey(key); }}
    loading={false}
    season={season}
    onSeason={setSeason}
    ratings={ratings}
    seasonPosters={seasonPosters}
    cards={cards}
  />;
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("cs");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const click = async (element: Element | null) => {
  await act(async () => { (element as HTMLElement).click(); });
};

describe("EpisodePicker", () => {
  it("leaves a chosen season that is gone", () => {
    const left = episodes.filter((episode) => episode.season !== 2);
    expect(episodePickerSeason(episodes, null, 2)).toBe(2);
    expect(episodePickerSeason(left, null, 2)).toBe(1);
    expect(episodePickerSeason([], null, 2), "the episodes are not loaded yet").toBe(2);
  });

  it("always draws the list with the chosen episode marked", async () => {
    await act(async () => { root.render(<Harness selected="/show/s01e01.mkv"/>); });

    // No collapsed "selected episode" box: the list is the one place to pick, always drawn.
    expect(host.querySelector(".episode-current")).toBeNull();
    expect(host.querySelectorAll(".episode-list button")).toHaveLength(1);
    expect(host.querySelector(".episode-list button.selected")!.getAttribute("aria-pressed")).toBe("true");
    // A row is a choice in place, not a link: no chevron promising another page.
    expect(host.querySelector(".episode-list button svg")).toBeNull();
  });

  it("filters by the selected season and lists specials last", async () => {
    await act(async () => { root.render(<Harness/>); });

    const select = host.querySelector<HTMLSelectElement>(".season-select")!;
    expect([...select.options].map((option) => option.textContent)).toEqual(["1. série", "2. série", "Speciály"]);
    expect([...select.options].map((option) => option.value)).toEqual(["1", "2", "0"]);
    expect([...host.querySelectorAll(".episode-list button b")].map((node) => node.textContent)).toEqual(["01×01"]);

    await act(async () => {
      select.value = "2";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect([...host.querySelectorAll(".episode-list button b")].map((node) => node.textContent)).toEqual(["02×01"]);

    await act(async () => {
      select.value = "0";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect([...host.querySelectorAll(".episode-list button b")].map((node) => node.textContent)).toEqual(["00×01"]);
  });

  it("another season chooses its first episode and keeps the list open", async () => {
    const onPick = vi.fn();
    await act(async () => { root.render(<Harness selected="/show/s01e01.mkv" onPick={onPick}/>); });
    const select = host.querySelector<HTMLSelectElement>(".season-select")!;

    await act(async () => {
      select.value = "2";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Play and the source row below follow the season, not the episode of the one just left.
    expect(onPick).toHaveBeenCalledWith("/show/s02e01.mkv");
    expect(host.querySelector(".episode-list button.selected b")!.textContent).toBe("02×01");
    expect(host.querySelector(".episode-current")).toBeNull();
  });

  it("picks an episode and keeps the list where it is", async () => {
    const onPick = vi.fn();
    await act(async () => { root.render(<Harness onPick={onPick}/>); });

    await click(host.querySelector(".episode-list button"));
    expect(onPick).toHaveBeenCalledWith("/show/s01e01.mkv");
    expect(host.querySelector(".episode-list")).not.toBeNull();
  });

  it("renders a localized rating only for the episode that has one", async () => {
    const ratings = new Map<string, EpisodeRating>([["/show/s01e01.mkv", { rating: 8.4, votes: 1234 }]]);
    await act(async () => { root.render(<Harness ratings={ratings}/>); });

    const ratingText = new Intl.NumberFormat("cs", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(8.4);
    const votesText = new Intl.NumberFormat("cs").format(1234);
    const shown = host.querySelector(".episode-rating")!;
    expect(shown.textContent).toBe(`★ ${ratingText}`);
    expect(shown.getAttribute("aria-label")).toBe(t("episodes.rating", { rating: ratingText }));
    expect(shown.getAttribute("title")).toBe(t("episodes.ratingVotes", { votes: votesText }));

    const select = host.querySelector<HTMLSelectElement>(".season-select")!;
    await act(async () => {
      select.value = "2";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.querySelector(".episode-list button")).not.toBeNull();
    expect(host.querySelector(".episode-rating")).toBeNull();
  });

  it("adds season tiles beside the list when most seasons have a poster, and keeps the list always", async () => {
    const onPick = vi.fn();
    const seasonPosters = new Map([[1, "/season-1.jpg"], [2, "/season-2.jpg"]]);
    await act(async () => { root.render(<Harness onPick={onPick} seasonPosters={seasonPosters}/>); });

    expect(host.querySelector(".season-select")).not.toBeNull();
    expect(host.querySelector(".season-tiles")!.getAttribute("role")).toBe("tablist");
    expect([...host.querySelectorAll("[role='tab']")].map((tile) => tile.textContent)).toEqual([
      "1. série", "2. série", "0Speciály",
    ]);
    expect(host.querySelectorAll("[role='tab']")[0]!.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelectorAll("[role='tab']")[2]!.querySelector(".season-tile-number")!.textContent).toBe("0");

    await click([...host.querySelectorAll("[role='tab']")].find((tile) => tile.textContent?.includes("2. série")) ?? null);
    expect(onPick).toHaveBeenCalledWith("/show/s02e01.mkv");
    expect(host.querySelectorAll("[role='tab']")[1]!.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector(".episode-list button b")!.textContent).toBe("02×01");

    await act(async () => { root.render(<Harness/>); });
    expect(host.querySelector(".season-tiles")).toBeNull();
    expect(host.querySelector(".season-select")).not.toBeNull();
  });

  it("gives a tile its focus back once, and never in a list opened later", async () => {
    const seasonPosters = new Map([[1, "/season-1.jpg"], [2, "/season-2.jpg"]]);
    const picker = (key: string, selected: string) => <Harness key={key} selected={selected} seasonPosters={seasonPosters}/>;
    await act(async () => { root.render(picker("first", "/show/s01e01.mkv")); });
    // The list redraws in place, so nothing is left to give back.
    await click(host.querySelectorAll("[role='tab']")[1]!);
    await act(async () => { (document.activeElement as HTMLElement | null)?.blur(); });
    await act(async () => { root.render(picker("later", "/show/s02e01.mkv")); });
    expect(host.querySelectorAll("[role='tab']")[1]!.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(document.body);
  });

  describe("a season chosen in a list that is then drawn anew", () => {
    const seasonPosters = new Map([[1, "/season-1.jpg"], [2, "/season-2.jpg"]]);
    const tiles = () => [...host.querySelectorAll<HTMLButtonElement>("[role='tab']")];
    let chosen: string;
    const draw = async (key: string, posters?: ReadonlyMap<number, string>) => {
      await act(async () => {
        root.render(<EpisodePicker key={key} episodes={episodes} selectedKey={key} onPick={(next) => { chosen = next; }} loading={false}
          season={null} onSeason={() => undefined} {...(posters ? { seasonPosters: posters } : {})}/>);
      });
    };
    const strip = () => host.querySelector<HTMLElement>(".season-tiles")!;

    it("takes no focus for a press that gave none", async () => {
      await draw("/show/s01e01.mkv", seasonPosters);
      strip().scrollLeft = 40;
      // A press by touch, or any in Safari, leaves the focus where it was.
      await click(tiles()[1]!);
      await draw(chosen, seasonPosters);
      expect(strip().scrollLeft).toBe(40);
      expect(document.activeElement).toBe(document.body);
    });

    it("gives focus and place back once the tiles are there, unless the viewer moved on", async () => {
      const elsewhere = document.body.appendChild(document.createElement("button"));
      for (const movedOn of [false, true]) {
        await draw("/show/s01e01.mkv", seasonPosters);
        strip().scrollLeft = 40;
        await act(async () => { tiles()[1]!.focus(); });
        await click(tiles()[1]!);
        await draw(chosen);
        expect(tiles()).toHaveLength(0);
        if (movedOn) elsewhere.focus();
        await draw(chosen, seasonPosters);
        expect(document.activeElement).toBe(movedOn ? elsewhere : tiles()[1]);
        expect(strip().scrollLeft).toBe(40);
      }
      elsewhere.remove();
    });
  });

  it("keeps a long-running show or a mostly posterless one to the list alone", async () => {
    const many = Array.from({ length: 13 }, (_, index) => ({ key: `/s${index + 1}`, season: index + 1, episode: 1, title: `S${index + 1}` }));
    const posters = new Map(many.map((episode) => [episode.season, `/p${episode.season}.jpg`] as [number, string]));
    await act(async () => { root.render(<EpisodePicker episodes={many} selectedKey="/s1" onPick={() => undefined} loading={false} season={null} onSeason={() => undefined} seasonPosters={posters}/>); });
    expect(host.querySelector(".season-tiles")).toBeNull();
    expect(host.querySelector(".season-select")).not.toBeNull();

    const few = many.slice(0, 4);
    const one = new Map([[1, "/p1.jpg"]]);
    await act(async () => { root.render(<EpisodePicker episodes={few} selectedKey="/s1" onPick={() => undefined} loading={false} season={null} onSeason={() => undefined} seasonPosters={one}/>); });
    expect(host.querySelector(".season-tiles")).toBeNull();
  });

  it("draws an episode's length and how far the viewer got", async () => {
    const episodes = [{ key: "/a", season: 1, episode: 1, title: "A", runtimeMinutes: 49, progress: 0.44 }, { key: "/b", season: 1, episode: 2, title: "B" }];
    await act(async () => { root.render(<EpisodePicker episodes={episodes} selectedKey="/a" onPick={() => undefined} loading={false} season={null} onSeason={() => undefined}/>); });
    const rows = host.querySelectorAll(".episode-list button");
    expect(rows[0]!.querySelector(".episode-length")!.textContent).toBe(t("episodes.minutes", { minutes: 49 }));
    expect((rows[0]!.querySelector(".episode-progress") as HTMLElement).style.width).toBe("44%");
    expect(rows[1]!.querySelector(".episode-length")).toBeNull();
    expect(rows[1]!.querySelector(".episode-progress")).toBeNull();
  });

  it("marks a watched episode with an accessible check", async () => {
    const rows = [
      { key: "/a", season: 1, episode: 1, title: "A", watched: true },
      { key: "/b", season: 1, episode: 2, title: "B", watched: false },
    ];
    await act(async () => { root.render(<EpisodePicker episodes={rows} selectedKey="/a" onPick={() => undefined} loading={false} season={null} onSeason={() => undefined}/>); });

    const check = host.querySelector(".episode-list button .episode-watched");
    expect(check).not.toBeNull();
    expect(check!.getAttribute("aria-label")).toBe(t("detail.action.watched"));
    expect(host.querySelectorAll(".episode-list button")[1]!.querySelector(".episode-watched")).toBeNull();
  });

  it("draws card frames, codes and synopses, and puts the code in an empty frame", async () => {
    const rows = [
      { key: "/with", season: 1, episode: 2, title: "With frame", still: "/frame.jpg", overview: "What happens." },
      { key: "/without", season: 1, episode: 3, title: "Without frame" },
    ];
    await act(async () => { root.render(<Harness rows={rows} cards/>); });

    const cards = host.querySelectorAll<HTMLButtonElement>(".episode-cards .episode-card-row");
    expect(cards).toHaveLength(2);
    expect(cards[0]!.querySelector(".episode-row-still img")!.getAttribute("src")).toBe("/frame.jpg");
    expect(cards[0]!.querySelector(".episode-row-overview")!.textContent).toBe("What happens.");
    expect(cards[0]!.querySelector(".episode-row-code")!.textContent).toBe("01×02");
    expect(cards[1]!.querySelector(".episode-row-still img")).toBeNull();
    expect(cards[1]!.querySelector(".episode-row-still b")!.textContent).toBe("01×03");
    expect(cards[1]!.querySelector(".episode-row-still b")!.getAttribute("aria-hidden")).toBe("true");
  });

  it("hides a failed card still for one delayed retry, then recovers when it loads", async () => {
    vi.useFakeTimers();
    const rows = [
      { key: "/broken", season: 1, episode: 2, title: "Broken", still: "/broken.jpg", progress: 0.4 },
      { key: "/working", season: 1, episode: 3, title: "Working", still: "/working.jpg", progress: 0.2 },
    ];
    await act(async () => { root.render(<Harness rows={rows} cards/>); });

    const cards = host.querySelectorAll<HTMLButtonElement>(".episode-card-row");
    const broken = cards[0]!;
    const image = broken.querySelector("img")!;
    const assigned = vi.spyOn(image, "src", "set");
    await act(async () => { image.dispatchEvent(new Event("error")); });

    expect(image.isConnected).toBe(true);
    expect(image.classList.contains("broken")).toBe(true);
    const fallback = broken.querySelector(".episode-row-still b")!;
    expect(fallback.textContent).toBe("01×02");
    expect(fallback.getAttribute("aria-hidden")).toBe("true");
    expect((broken.querySelector(".episode-progress") as HTMLElement).style.width).toBe("40%");

    const sibling = cards[1]!;
    expect(sibling.querySelector("img")!.getAttribute("src")).toBe("/working.jpg");
    expect(sibling.querySelector(".episode-row-still b")).toBeNull();
    expect((sibling.querySelector(".episode-progress") as HTMLElement).style.width).toBe("20%");

    act(() => { vi.advanceTimersByTime(BROKEN_RETRY_MS); });
    expect(assigned).toHaveBeenCalledWith("/broken.jpg");
    expect(assigned).toHaveBeenCalledTimes(1);

    await act(async () => { image.dispatchEvent(new Event("load")); });
    expect(image.classList.contains("broken")).toBe(false);
    expect(broken.querySelector(".episode-row-still b")).toBeNull();
    expect((broken.querySelector(".episode-progress") as HTMLElement).style.width).toBe("40%");
  });

  it("recovers a card whose failed still is replaced by another source", async () => {
    vi.useFakeTimers();
    const rows = [{ key: "/episode", season: 1, episode: 2, title: "Episode", still: "/old.jpg", progress: 0.4 }];
    await act(async () => { root.render(<Harness rows={rows} cards/>); });
    const failed = host.querySelector<HTMLImageElement>(".episode-card-row img")!;
    await act(async () => { failed.dispatchEvent(new Event("error")); });
    expect(failed.classList.contains("broken")).toBe(true);
    expect(host.querySelector(".episode-card-row b")!.getAttribute("aria-hidden")).toBe("true");

    await act(async () => {
      root.render(<Harness rows={[{ ...rows[0]!, still: "/new.jpg" }]} cards/>);
    });

    const image = host.querySelector<HTMLImageElement>(".episode-card-row img")!;
    expect(image).not.toBe(failed);
    expect(image.getAttribute("src")).toBe("/new.jpg");
    expect(image.classList.contains("broken")).toBe(false);
    expect(host.querySelector(".episode-card-row b")).toBeNull();
    expect((host.querySelector(".episode-progress") as HTMLElement).style.width).toBe("40%");
  });

  it("draws card length, rating and watched chips", async () => {
    const rows = [{ key: "/a", season: 1, episode: 1, title: "A", runtimeMinutes: 49, watched: true }];
    const ratings = new Map<string, EpisodeRating>([["/a", { rating: 8.4, votes: 1234 }]]);
    await act(async () => { root.render(<Harness rows={rows} ratings={ratings} cards/>); });

    const card = host.querySelector(".episode-card-row")!;
    expect(card.querySelector(".episode-length")!.textContent).toBe(t("episodes.minutes", { minutes: 49 }));
    expect(card.querySelector(".episode-rating")).not.toBeNull();
    expect(card.querySelector(".episode-watched")).not.toBeNull();
  });

  it("picks a card in place and marks the chosen card as pressed", async () => {
    const onPick = vi.fn();
    const rows = [
      { key: "/a", season: 1, episode: 1, title: "A" },
      { key: "/b", season: 1, episode: 2, title: "B" },
    ];
    await act(async () => { root.render(<Harness rows={rows} cards selected="/a" onPick={onPick}/>); });

    let cards = host.querySelectorAll<HTMLButtonElement>(".episode-card-row");
    expect(cards[0]!.getAttribute("aria-pressed")).toBe("true");
    await click(cards[1]!);
    expect(onPick).toHaveBeenCalledWith("/b");
    cards = host.querySelectorAll<HTMLButtonElement>(".episode-card-row");
    expect(cards[1]!.getAttribute("aria-pressed")).toBe("true");
  });

  it("offers season, up-to and show watched marks and calls their actions", async () => {
    const onSeason = vi.fn();
    const onUpTo = vi.fn();
    const onShow = vi.fn();
    await act(async () => {
      root.render(<EpisodePicker episodes={episodes} selectedKey="/show/s01e01.mkv" onPick={() => undefined} loading={false} season={null}
        onSeason={() => undefined} watchedMenu={{ onSeason, onUpTo, onShow }}/>);
    });

    const trigger = host.querySelector<HTMLButtonElement>(".episode-watched-menu")!;
    expect(trigger.getAttribute("aria-label")).toBe(t("episodes.watchedMenu"));
    const choose = async (label: string) => {
      await click(trigger);
      const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((button) => button.textContent === label);
      expect(item).not.toBeUndefined();
      await click(item ?? null);
    };

    await choose(t("episodes.markSeasonWatched", { season: 1 }));
    expect(onSeason).toHaveBeenLastCalledWith(1, true);
    await choose(t("episodes.markSeasonUnwatched", { season: 1 }));
    expect(onSeason).toHaveBeenLastCalledWith(1, false);
    await choose(t("episodes.markUpToWatched", { episode: "01×01" }));
    expect(onUpTo).toHaveBeenCalledWith("/show/s01e01.mkv");
    await choose(t("episodes.markShowWatched"));
    expect(onShow).toHaveBeenLastCalledWith(true);
    await choose(t("episodes.markShowUnwatched"));
    expect(onShow).toHaveBeenLastCalledWith(false);
  });

  it("orders the watched menu between the season select and the downloads", async () => {
    await act(async () => {
      root.render(<EpisodePicker episodes={episodes} selectedKey="/show/s01e01.mkv" onPick={() => undefined} loading={false} season={null}
        onSeason={() => undefined} bulk={{ onSeason: vi.fn(), onSeries: vi.fn() }}
        watchedMenu={{ onSeason: vi.fn(), onUpTo: vi.fn(), onShow: vi.fn() }}/>);
    });

    const controls = [...host.querySelectorAll(".episode-tools > .season-select, .episode-tools > .episode-watched-menu, .episode-tools > .episode-bulk")];
    expect(controls.map((control) => control.classList.contains("season-select") ? "season"
      : control.classList.contains("episode-watched-menu") ? "watched" : "download")).toEqual(["season", "watched", "download", "download"]);
  });

  it("disables the up-to mark when no episode is selected", async () => {
    await act(async () => {
      root.render(<EpisodePicker episodes={episodes} selectedKey={null} onPick={() => undefined} loading={false} season={null}
        onSeason={() => undefined} watchedMenu={{ onSeason: vi.fn(), onUpTo: vi.fn(), onShow: vi.fn() }}/>);
    });

    await click(host.querySelector(".episode-watched-menu"));
    const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((button) => button.textContent === t("episodes.markUpToWatched", { episode: "--×--" }));
    expect(item?.disabled).toBe(true);
  });
});

describe("EpisodeCard", () => {
  it("names the episode with its numbering, facts and synopsis, and keeps their room while they are unknown", async () => {
    await act(async () => { root.render(<EpisodeCard episode={{ key: "/a", season: 4, episode: 1, title: "Pilot", runtimeMinutes: 49 }}
      still="/still.jpg" overview="It starts." rating="7,0" remainingMinutes={26}/>); });
    const card = host.querySelector(".episode-card")!;
    expect(card.querySelector("h3")!.textContent).toBe("04×01 Pilot");
    expect(card.querySelector(".episode-card-meta")!.textContent).toBe(`★ 7,0 · ${t("episodes.minutes", { minutes: 49 })} · ${t("episodes.remaining", { minutes: 26 })}`);
    expect(card.querySelector(".episode-card-overview")!.textContent).toBe("It starts.");
    expect(card.querySelector("img")!.getAttribute("src")).toBe("/still.jpg");

    await act(async () => { root.render(<EpisodeCard episode={{ key: "/a", season: 1, episode: 1, title: "Pilot" }}/>); });
    // The still's box and the text lines keep their room, with the code standing in until a frame arrives.
    expect(host.querySelector(".episode-card-still")).not.toBeNull();
    expect(host.querySelector(".episode-card img")).toBeNull();
    expect(host.querySelector(".episode-card-still b")!.textContent).toBe("01×01");
    expect(host.querySelector(".episode-card-still b")!.getAttribute("aria-hidden")).toBe("true");
    expect(host.querySelector(".episode-card-meta")!.textContent).toBe("");
    expect(host.querySelector(".episode-card-overview")!.textContent).toBe("");

    await act(async () => { root.render(<EpisodeCard episode={{ key: "/a", season: 1, episode: 1, title: "Pilot" }} overview="Pilot"/>); });
    expect(host.querySelector(".episode-card-overview")!.textContent).toBe("");
  });

  it("marks a frame that is still on its way, and lets the picture in once it has loaded", async () => {
    await act(async () => { root.render(<EpisodeCard episode={{ key: "/a", season: 1, episode: 2, title: "Next" }} still="/slow.jpg"/>); });
    const still = host.querySelector(".episode-card-still")!;
    const image = still.querySelector("img")!;
    expect(still.classList.contains("loading")).toBe(true);
    expect(image.classList.contains("loaded")).toBe(false);
    await act(async () => { image.dispatchEvent(new Event("load")); });
    expect(still.classList.contains("loading")).toBe(false);
    expect(image.classList.contains("loaded")).toBe(true);
  });

  it("stops marking a frame as loading once it has failed", async () => {
    await act(async () => { root.render(<EpisodeCard episode={{ key: "/a", season: 1, episode: 3, title: "Gone" }} still="/gone.jpg"/>); });
    const still = host.querySelector(".episode-card-still")!;
    await act(async () => { still.querySelector("img")!.dispatchEvent(new Event("error")); });
    expect(still.classList.contains("loading")).toBe(false);
    expect(still.querySelector("b")!.textContent).toBe("01×03");
  });

  it("hides a failed chosen still for one retry, then recovers when it loads", async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(<EpisodeCard episode={{ key: "/a", season: 2, episode: 1, title: "Pilot" }} still="/broken.jpg"/>);
    });
    const still = host.querySelector(".episode-card-still")!;
    const image = still.querySelector("img")!;
    const assigned = vi.spyOn(image, "src", "set");
    await act(async () => { image.dispatchEvent(new Event("error")); });

    expect(image.isConnected).toBe(true);
    expect(image.classList.contains("broken")).toBe(true);
    expect(still.querySelector("b")!.textContent).toBe("02×01");
    expect(still.querySelector("b")!.getAttribute("aria-hidden")).toBe("true");

    act(() => { vi.advanceTimersByTime(BROKEN_RETRY_MS); });
    expect(assigned).toHaveBeenCalledWith("/broken.jpg");
    expect(assigned).toHaveBeenCalledTimes(1);

    await act(async () => { image.dispatchEvent(new Event("load")); });
    expect(image.classList.contains("broken")).toBe(false);
    expect(host.querySelector(".episode-card-still b")).toBeNull();
  });
});

describe("EpisodePicker while more episodes load", () => {
  it("keeps the rows it has instead of a loading screen", async () => {
    const episodes = [{ key: "/a", season: 1, episode: 1, title: "A" }];
    await act(async () => { root.render(<EpisodePicker episodes={episodes} selectedKey="/a" onPick={() => undefined} loading season={null} onSeason={() => undefined}/>); });
    expect(host.querySelectorAll(".episode-list button")).toHaveLength(1);
    expect(host.querySelector(".loading")).toBeNull();
    await act(async () => { root.render(<EpisodePicker episodes={[]} selectedKey={null} onPick={() => undefined} loading season={null} onSeason={() => undefined}/>); });
    expect(host.querySelector(".loading")).not.toBeNull();
  });
});

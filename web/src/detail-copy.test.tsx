import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ChildModeProvider } from "./child-mode";
import { DetailRatings, metascoreTone, ratingsFrom } from "./detail-copy";
import { localeTag, setLocale } from "./i18n";
import type { SiteLink, TitleExtras } from "./types";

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

describe("DetailRatings critic scores", () => {
  it("renders Rotten Tomatoes, Metacritic and Letterboxd after TMDB", () => {
    act(() => root.render(
      <DetailRatings tmdb={8.7} rottenTomatoes={91} metacritic={82} letterboxd={4.3}/>,
    ));

    const row = host.querySelector(".detail-ratings")!;
    expect([...row.querySelectorAll(".detail-rate b")].map((label) => label.className.split(" ")[0]))
      .toEqual(["tmdb", "rt", "metacritic", "letterboxd"]);
    // Every score reads out of ten: 91 % → 9.1, Metascore 82 → 8.2, Letterboxd 4.3 of five → 8.6.
    const score = (value: number) => new Intl.NumberFormat(localeTag(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value);
    const percent = score(9.1);
    expect(row.querySelector(".rt")!.parentElement!.textContent).toBe(`RT${percent}`);
    expect(row.querySelector(".metacritic")!.parentElement!.getAttribute("aria-label")).toBe(`Metacritic ${score(8.2)}`);
    // The Metascore's band colours the MC mark, the way Rotten Tomatoes colours its own.
    expect(row.querySelector(".metacritic")!.parentElement!.textContent).toBe(`MC${score(8.2)}`);
    expect(row.querySelector(".metacritic")!.className).toBe("metacritic good");
    const letterboxd = score(8.6);
    expect(row.querySelector(".letterboxd")!.parentElement!.getAttribute("aria-label")).toBe(`Letterboxd ${letterboxd}`);
    expect(row.querySelector(".letterboxd")!.parentElement!.textContent).toBe(letterboxd);
    expect(row.querySelector(".letterboxd")!.getAttribute("aria-hidden")).toBe("true");
    expect(row.querySelector(".rt")!.parentElement!.getAttribute("aria-label")).toBe(`Rotten Tomatoes ${percent}`);
  });

  it("marks a Rotten Tomatoes score under 60 % as rotten", () => {
    act(() => root.render(<DetailRatings rottenTomatoes={59}/>));
    expect(host.querySelector(".rt")!.className).toBe("rt rotten");
    act(() => root.render(<DetailRatings rottenTomatoes={60}/>));
    expect(host.querySelector(".rt")!.className).toBe("rt");
  });

  it("colours the Metascore by Metacritic's own bands", () => {
    expect([100, 61, 60, 40, 39, 0].map(metascoreTone)).toEqual(["good", "good", "mixed", "mixed", "bad", "bad"]);
  });

  it("renders nothing when every rating is absent", () => {
    act(() => root.render(<DetailRatings/>));
    expect(host.querySelector(".detail-ratings")).toBeNull();
  });
});

describe("ratingsFrom critic scores", () => {
  it("keeps values in range and drops values outside it", () => {
    const extras: TitleExtras = {
      people: [],
      related: [],
      ratings: {
        rottenTomatoes: 0,
        metacritic: 101,
        letterboxd: 5,
      },
      source: "addon",
    };
    expect(ratingsFrom(extras)).toEqual({
      rottenTomatoes: 0,
      letterboxd: 5,
    });

    extras.ratings = { rottenTomatoes: -1, metacritic: 82, letterboxd: 5.1 };
    expect(ratingsFrom(extras)).toEqual({ metacritic: 82 });
  });
});

describe("DetailRatings links", () => {
  const sites: SiteLink[] = [
    { site: "csfd", url: "https://www.csfd.cz/film/6672/" },
    { site: "tmdb", url: "https://www.themoviedb.org/movie/31410?language=cs-CZ" },
    { site: "imdb", url: "https://www.imdb.com/title/tt0090257/" },
  ];
  const links = {
    rottenTomatoes: "https://www.rottentomatoes.com/m/x",
    metacritic: "https://www.metacritic.com/movie/x/",
    letterboxd: "https://letterboxd.com/film/x/",
  };

  it("turns every score into a link to its site and adds ČSFD without a score", () => {
    act(() => root.render(<DetailRatings imdb="7.6" tmdb={7.3} rottenTomatoes={94} metacritic={95} letterboxd={4.1} links={links} sites={sites}/>));
    const anchors = [...host.querySelectorAll<HTMLAnchorElement>("a.detail-rate")];
    expect(anchors.map((anchor) => anchor.href)).toEqual([
      "https://www.imdb.com/title/tt0090257/",
      "https://www.themoviedb.org/movie/31410?language=cs-CZ",
      "https://www.rottentomatoes.com/m/x",
      "https://www.metacritic.com/movie/x/",
      "https://letterboxd.com/film/x/",
      "https://www.csfd.cz/film/6672/",
    ]);
    expect(anchors.every((anchor) => anchor.target === "_blank" && anchor.rel === "noopener noreferrer")).toBe(true);
    expect(anchors[0]!.getAttribute("aria-label")).toBe("IMDb 7.6");
    expect(anchors[0]!.title).toBe("IMDb 7.6 · Open on IMDb");
    expect(anchors[5]!.textContent).toBe("ČSFD");
    expect(anchors[5]!.getAttribute("aria-label")).toBe("Open on ČSFD");
  });

  it("keeps a site's link when the title has no score there", () => {
    act(() => root.render(<DetailRatings sites={sites}/>));
    expect([...host.querySelectorAll("a.detail-rate")].map((anchor) => anchor.textContent)).toEqual(["IMDb", "TMDB", "ČSFD"]);
  });

  it("links nothing for a child", () => {
    act(() => root.render(<ChildModeProvider child catalogue={false}>
      <DetailRatings imdb="7.6" rottenTomatoes={94} links={links} sites={sites}/>
    </ChildModeProvider>));
    expect(host.querySelectorAll("a").length).toBe(0);
    expect(host.querySelectorAll(".detail-rate").length).toBe(2);
  });

  it("keeps only links to the scores' own sites", () => {
    const extras = { people: [], related: [], source: "tmdb", ratings: {
      rottenTomatoes: 94, metacritic: 95, letterboxd: 4,
      links: { rottenTomatoes: "https://evil.example/m/x", metacritic: "http://www.metacritic.com/movie/x/", letterboxd: "https://letterboxd.com/film/x/" },
    } } as TitleExtras;
    expect(ratingsFrom(extras).links).toEqual({ letterboxd: "https://letterboxd.com/film/x/" });
  });
});

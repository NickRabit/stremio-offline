import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DetailRatings, ratingsFrom } from "./detail-copy";
import { localeTag, setLocale } from "./i18n";
import type { TitleExtras } from "./types";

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
    expect([...row.querySelectorAll(".detail-rate b")].map((label) => label.textContent))
      .toEqual(["TMDB", "RT", "Metacritic", "Letterboxd"]);
    const percent = new Intl.NumberFormat(localeTag(), { style: "percent", maximumFractionDigits: 0 }).format(0.91);
    expect(row.querySelector(".rt")!.parentElement!.textContent).toBe(`RT${percent}`);
    expect(row.querySelector(".metacritic")!.parentElement!.textContent).toBe("Metacritic82");
    expect(row.querySelector(".letterboxd")!.parentElement!.textContent).toBe("Letterboxd4.3");
    expect(row.querySelector(".rt")!.parentElement!.getAttribute("aria-label")).toBe(`Rotten Tomatoes ${percent}`);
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

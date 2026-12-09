import { describe, expect, it } from "vitest";
import type { HomeCard, HomeRowId } from "../../server/src/home";
import type { HomeRows } from "./home-state";
import { spotlightSlides } from "./home-spotlight";

const discovery = (name: string, wide?: string, year?: string): HomeCard => ({
  kind: "discovery", key: `movie:${name}`, type: "movie", id: name, name, title: name,
  ...(wide ? { wide } : {}),
  ...(year ? { year } : {}),
});

const rows: HomeRowId[] = ["resume", "catalog:addon:movie:top"];
const states: HomeRows = {
  resume: {
    status: "ok", hasMore: false, partial: false, request: 1,
    items: [discovery("First", "first.jpg", "2001"), discovery("No wide"), discovery("Third", "third.jpg")],
  },
  "catalog:addon:movie:top": {
    status: "ok", hasMore: false, partial: false, request: 1,
    items: [discovery("Second", "second.jpg"), discovery("  first  ", "duplicate.jpg"), discovery("Fourth", "fourth.jpg")],
  },
};

describe("spotlightSlides", () => {
  it("interleaves rows, skips cards without a wide picture and drops repeated titles", () => {
    const slides = spotlightSlides(rows, states);
    expect(slides.map((slide) => slide.title)).toEqual(["First", "Second", "Third", "Fourth"]);
    expect(slides.map((slide) => slide.image)).toEqual(["first.jpg", "second.jpg", "third.jpg", "fourth.jpg"]);
    expect(slides.map((slide) => slide.row)).toEqual([rows[0], rows[1], rows[0], rows[1]]);
    expect(slides[0]?.caption).toBe("2001");
  });

  it("stops at the requested limit", () => {
    expect(spotlightSlides(rows, states, 2).map((slide) => slide.title)).toEqual(["First", "Second"]);
  });

  it("stops at twelve slides by default", () => {
    const many = Array.from({ length: 14 }, (_, index) => discovery(`Title ${index}`, `${index}.jpg`));
    const slides = spotlightSlides(["resume"], {
      resume: { status: "ok", items: many, hasMore: false, partial: false, request: 1 },
    });
    expect(slides).toHaveLength(12);
  });
});

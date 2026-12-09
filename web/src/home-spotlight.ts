import type { HomeCard, HomeRowId } from "../../server/src/home";
import { homeCardTitle } from "./HomeCard";
import type { HomeRows } from "./home-state";

export interface SpotlightSlide {
  key: string;
  row: HomeRowId;
  card: HomeCard;
  title: string;
  caption?: string;
  image: string;
}

const captionOf = (card: HomeCard): string | undefined => {
  if (card.kind === "tonight" || card.kind === "discovery" || card.kind === "favorite-catalogue" || card.kind === "list-title") {
    return card.year;
  }
  return undefined;
};

export function spotlightSlides(rows: HomeRowId[], states: HomeRows, limit = 12): SpotlightSlide[] {
  if (limit <= 0) return [];
  const slides: SpotlightSlide[] = [];
  const titles = new Set<string>();

  for (let index = 0; slides.length < limit; index += 1) {
    let found = false;
    for (const row of rows) {
      const card = states[row]?.items[index];
      if (!card) continue;
      found = true;
      if (!card.wide) continue;

      const title = homeCardTitle(card);
      const normalized = title.trim().toLocaleLowerCase();
      if (titles.has(normalized)) continue;
      titles.add(normalized);
      const caption = captionOf(card);

      slides.push({
        key: `${row}:${card.key}`,
        row,
        card,
        title,
        ...(caption ? { caption } : {}),
        image: card.wide,
      });
      if (slides.length >= limit) break;
    }
    if (!found) break;
  }

  return slides;
}

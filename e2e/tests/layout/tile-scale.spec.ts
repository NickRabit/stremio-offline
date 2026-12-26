import { expect, test, type Page } from "@playwright/test";
import { chooseCatalog } from "../catalog-picker";
import { goToView, reload, reopen } from "../nav";

// One tile-size step is one tile across the pages. Home's strip draws the step's width exactly; a
// grid fills its row with tiles near it -- never under 85 % of it, never ending a row in an empty
// slot, never down to one column on a desktop window. Before the shared scale the catalogue beside
// its panel drew medium posters at 126 px against Home's 208 px; with exact-width tracks a row
// ended in half a panel of nothing.

const KEYS = ["tileSize", "homeTileShape", "catalogTileShape", "catalogOpen", "libraryTileShape", "favoritesTileShape", "followingTileShape"] as const;
type Layout = Partial<Record<typeof KEYS[number], string>>;
const poster: Layout = { homeTileShape: "poster", catalogTileShape: "poster", libraryTileShape: "poster", favoritesTileShape: "poster", followingTileShape: "poster", catalogOpen: "panel" };
const wide: Layout = { homeTileShape: "wide", catalogTileShape: "wide", libraryTileShape: "wide", favoritesTileShape: "wide", followingTileShape: "wide", catalogOpen: "panel" };

// Favourites and the following planner are answered here: a real star or follow would touch the
// account's own data, and a follow's checks would queue downloads.
const now = new Date().toISOString();
const follow = (index: number) => ({
  id: `tile-scale-${index}`, ownerUserId: "e2e", type: "series", metaId: `tt-tile-${index}`, name: `Seriál ${index}`,
  createdAt: now, updatedAt: now, enabled: true, revision: 1, nextCheckAt: now, failures: 0, episodeCount: 3,
  downloads: { queued: 0, waiting: 0, completed: 0, skipped: 0, attention: 0 },
});
const episode = { followId: "tile-scale-0", type: "series", metaId: "tt-tile-0", name: "Seriál 0", videoId: "tt-tile-0:1:1", season: 1, episode: 1, released: now };
const favourite = (index: number) => ({ kind: "catalog", type: "movie", id: `tt-tile-${index}`, name: `Film ${index}`, year: "2024" });
const MANY = 24;

const save = async (page: Page, patch: Layout) => {
  expect((await page.request.patch("/api/settings", { data: patch })).ok()).toBe(true);
};

/** The first item's width once it is laid out, as the sample that passed the check: a shelf swaps
 *  its placeholders for cards after it first shows. */
const width = async (page: Page, selector: string) => {
  let sample = 0;
  await expect.poll(async () => {
    sample = await page.locator(selector).first().evaluate((element) => element.getBoundingClientRect().width).catch(() => 0);
    return sample;
  }).toBeGreaterThan(0);
  return sample;
};

type Row = { width: number; columns: number; slack: number; count: number; half: number };
/** The first row of a grid: its tile width, how many tiles it holds and the room left after it.
 *  Found and measured in one evaluation: a list redrawn between two would leave the first tile
 *  outside the page. */
const row = async (page: Page, selector: string): Promise<Row> => {
  const samples: Row[] = [];
  await expect.poll(async () => {
    const sample = await page.evaluate((selector) => {
      const items = [...document.querySelectorAll<HTMLElement>(selector)];
      const box = items[0]?.getBoundingClientRect();
      if (!box?.width) return null;
      const inRow = items.filter((item) => Math.abs(item.getBoundingClientRect().top - box.top) < 2);
      const grid = items[0].parentElement!;
      const style = getComputedStyle(grid);
      const right = grid.getBoundingClientRect().right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
      const left = grid.getBoundingClientRect().left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth);
      const half = (right - left - parseFloat(style.columnGap)) / 2;
      return { width: box.width, columns: inRow.length, slack: right - inRow[inRow.length - 1].getBoundingClientRect().right, count: items.length, half };
    }, selector);
    if (sample) samples.push(sample);
    return samples.length;
  }, { message: `${selector} is laid out` }).toBeGreaterThan(0);
  return samples[0];
};

const expectNear = (grid: Row, step: number, label: string) => {
  // Two columns win over the step: a narrow panel halves its row rather than showing one tile.
  expect(grid.width, `${label}: tile under 85 % of the step`).toBeGreaterThanOrEqual(Math.min(step * 0.85, grid.half - 20) - 1);
  expect(grid.columns, `${label}: a single column`).toBeGreaterThanOrEqual(2);
  // A row that wraps is a full one: no slot left empty at its end. Scrollbar and rounding fit in 20 px.
  if (grid.count > grid.columns) expect(grid.slack, `${label}: room for another tile`).toBeLessThan(Math.min(step * 0.85, 20));
};

const open = (page: Page, view: string) => goToView(page, view);

const home = async (page: Page) => {
  await reopen(page);
  await page.evaluate(() => localStorage.removeItem("tile-layout"));
  await reload(page);
  await open(page, "Domů");
  return width(page, ".home-row .resume-strip:not(.skeleton) .home-card");
};

const catalog = async (page: Page) => {
  await open(page, "Katalog");
  await chooseCatalog(page, /Filmy/, "movie");
  // The closed picker gives back its history entry a moment later, and that move would cancel the
  // next navigation. The catalogue itself stands one entry above Home.
  await expect.poll(() => page.evaluate(() => Number(history.state?.inside ?? 0))).toBe(1);
  return row(page, ".poster-grid .poster-card");
};

test.describe("tile scale", () => {
  let before: Layout = {};

  test.beforeEach(async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "the scale is measured on the window sizes set below");
    await page.route("**/api/follows", (route) => route.request().method() === "GET"
      ? route.fulfill({ json: { follows: Array.from({ length: MANY }, (_, index) => follow(index)) } }) : route.fallback());
    await page.route("**/api/follows/new-episodes", (route) => route.fulfill({ json: { items: [episode] } }));
    await page.route("**/api/favorites?*", (route) => route.fulfill({ json: {
      items: Array.from({ length: MANY }, (_, index) => favourite(index)), total: MANY, pending: false,
    } }));
    // The fixture catalogue has one film; a row needs enough of them to wrap.
    await page.route("**/api/catalog?*", (route) => route.fulfill({ json: Array.from({ length: MANY }, (_, index) => ({ id: `tt-tile-${index}`, type: "movie", name: `Film ${index}` })) }));
    await page.goto("/");
    const settings = await (await page.request.get("/api/settings")).json() as Record<string, string>;
    before = Object.fromEntries(KEYS.filter((key) => key in settings).map((key) => [key, settings[key]]));
  });

  test.afterEach(async ({ page }) => {
    await save(page, before);
    await page.unrouteAll({ behavior: "wait" });
  });

  for (const viewport of [1440, 1920]) for (const tileSize of ["medium", "xlarge"]) {
    test(`a ${tileSize} tile keeps its size on every page at ${viewport}px`, async ({ page }) => {
      await page.setViewportSize({ width: viewport, height: 900 });

      await save(page, { ...poster, tileSize });
      const posterWidth = await home(page);
      expectNear(await catalog(page), posterWidth, "catalogue panel, poster");
      await open(page, "Oblíbené");
      expectNear(await row(page, ".favorites-grid .browse-item"), posterWidth, "favourites, poster");
      await open(page, "Sledované");
      expectNear(await row(page, ".following-grid .browse-item"), posterWidth, "following, poster");
      await save(page, { catalogOpen: "detail" });
      await reload(page);
      expectNear(await catalog(page), posterWidth, "catalogue detail, poster");

      await save(page, { ...wide, tileSize });
      const wideWidth = await home(page);
      expect(wideWidth).toBeGreaterThan(posterWidth * 1.3);
      expectNear(await catalog(page), wideWidth, "catalogue panel, wide");
      await open(page, "Oblíbené");
      expectNear(await row(page, ".favorites-grid .browse-item"), wideWidth, "favourites, wide");
      await open(page, "Sledované");
      expect(Math.abs(await width(page, ".following-new-episodes .resume-strip .browse-item") - wideWidth)).toBeLessThanOrEqual(1);
      expectNear(await row(page, ".following-grid .browse-item"), wideWidth, "following, wide");
    });
  }

  test("each step is visibly larger than the one before", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const widths: number[] = [];
    for (const tileSize of ["compact", "small", "medium", "large", "xlarge"]) {
      await save(page, { ...poster, tileSize });
      widths.push(await home(page));
    }
    for (let step = 1; step < widths.length; step++) expect(widths[step] / widths[step - 1]).toBeGreaterThan(1.12);
  });

  test("a library card standing alone stays about two tiles wide", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await save(page, { ...poster, tileSize: "medium" });
    const posterWidth = await home(page);
    await page.route("**/api/library/browse?*", (route) => route.fulfill({ json: {
      path: "", items: [{ kind: "library", path: "tile-scale", name: "Filmy", fileCount: 3, enabled: true }], total: 1, pending: false,
    } }));
    await open(page, "Knihovna");
    const card = await row(page, ".library-page .browse-grid .browse-item.library");
    expect(card.width).toBeGreaterThanOrEqual(posterWidth * 1.6 - 1);
    expect(card.width).toBeLessThan(posterWidth * 2.5);
  });

  // Both short layouts draw Home's tiles at 16:9 whatever shape is saved, so the saved shape must
  // not change their width either.
  for (const [viewportWidth, viewportHeight] of [[844, 390], [1024, 390]]) {
    test(`a ${viewportWidth}x${viewportHeight} window sizes Home by the 16:9 tile it draws, whatever shape is saved`, async ({ page }) => {
      await page.setViewportSize({ width: viewportWidth, height: viewportHeight });
      await save(page, { ...poster, tileSize: "medium" });
      const savedPoster = await home(page);
      await save(page, { ...wide, tileSize: "medium" });
      expect(Math.abs(await home(page) - savedPoster)).toBeLessThanOrEqual(1);
    });
  }
});

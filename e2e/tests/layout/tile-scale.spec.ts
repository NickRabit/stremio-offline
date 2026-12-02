import { expect, test, type Page } from "@playwright/test";
import { chooseCatalog } from "../catalog-picker";
import { goToView } from "../nav";

// One tile-size step is one tile across the pages: Home's strip and every grid draw the same
// width. Before the shared scale the catalogue beside its panel drew medium posters at 126 px
// against Home's 208 px.

const KEYS = ["tileSize", "homeTileShape", "catalogTileShape", "catalogOpen", "libraryTileShape", "favoritesTileShape", "followingTileShape"] as const;
type Layout = Partial<Record<typeof KEYS[number], string>>;
const poster: Layout = { homeTileShape: "poster", catalogTileShape: "poster", libraryTileShape: "poster", favoritesTileShape: "poster", followingTileShape: "poster", catalogOpen: "panel" };
const wide: Layout = { homeTileShape: "wide", catalogTileShape: "wide", libraryTileShape: "wide", favoritesTileShape: "wide", followingTileShape: "wide", catalogOpen: "panel" };

// The following planner reads its rows from these two routes; answering them here gives the page a
// grid and a new-episodes strip without a real follow, whose checks would queue downloads.
const now = new Date().toISOString();
const follow = {
  id: "tile-scale", ownerUserId: "e2e", type: "series", metaId: "tt-e2e-series", name: "Zkušební seriál",
  createdAt: now, updatedAt: now, enabled: true, revision: 1, nextCheckAt: now, failures: 0, episodeCount: 3,
  downloads: { queued: 0, waiting: 0, completed: 0, skipped: 0, attention: 0 },
};
const episode = { followId: "tile-scale", type: "series", metaId: "tt-e2e-series", name: "Zkušební seriál", videoId: "tt-e2e-series:1:1", season: 1, episode: 1, released: now };

const save = async (page: Page, patch: Layout) => {
  expect((await page.request.patch("/api/settings", { data: patch })).ok()).toBe(true);
};

/** The width of the first match once it is laid out, as the sample that passed the check: a shelf
 *  swaps its placeholders for cards after it first shows. */
const width = async (page: Page, selector: string) => {
  let sample = 0;
  await expect.poll(async () => {
    sample = await page.locator(selector).first().evaluate((element) => element.getBoundingClientRect().width).catch(() => 0);
    return sample;
  }).toBeGreaterThan(0);
  return sample;
};

const open = async (page: Page, view: string) => {
  await goToView(page, view);
};

const home = async (page: Page) => {
  await page.goto("/");
  await page.evaluate(() => localStorage.removeItem("tile-layout"));
  await page.reload();
  await open(page, "Domů");
  return width(page, ".home-row .resume-strip:not(.skeleton) .home-card");
};

const catalog = async (page: Page) => {
  await open(page, "Katalog");
  await chooseCatalog(page, /Filmy/, "movie");
  return width(page, ".poster-grid .poster-card");
};

test.describe("tile scale", () => {
  let before: Layout = {};

  test.beforeEach(async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "the scale is measured on the desktop window sizes set below");
    await page.route("**/api/follows", (route) => route.request().method() === "GET" ? route.fulfill({ json: { follows: [follow] } }) : route.fallback());
    await page.route("**/api/follows/new-episodes", (route) => route.fulfill({ json: { items: [episode] } }));
    await page.goto("/");
    const settings = await (await page.request.get("/api/settings")).json() as Record<string, string>;
    before = Object.fromEntries(KEYS.filter((key) => key in settings).map((key) => [key, settings[key]]));
    expect((await page.request.post("/api/watchlist", { data: { type: "movie", id: "tt-e2e-movie", favorite: true } })).ok()).toBe(true);
  });

  test.afterEach(async ({ page }) => {
    await page.request.post("/api/watchlist", { data: { type: "movie", id: "tt-e2e-movie", favorite: false } });
    await save(page, before);
    await page.unrouteAll({ behavior: "wait" });
  });

  for (const viewport of [1440, 1920]) for (const tileSize of ["medium", "xlarge"]) {
    test(`a ${tileSize} tile is the same on every page at ${viewport}px`, async ({ page }) => {
      await page.setViewportSize({ width: viewport, height: 900 });

      await save(page, { ...poster, tileSize });
      const posterWidth = await home(page);
      const posters: Record<string, number> = {};
      posters.catalogPanel = await catalog(page);
      await open(page, "Knihovna");
      posters.library = await width(page, ".library-page .browse-grid .browse-item:not(.library)");
      await open(page, "Oblíbené");
      posters.favorites = await width(page, ".favorites-grid .browse-item");
      await open(page, "Sledované");
      posters.following = await width(page, ".following-grid .browse-item");
      await save(page, { catalogOpen: "detail" });
      await page.reload();
      posters.catalogDetail = await catalog(page);

      await save(page, { ...wide, tileSize });
      const wideWidth = await home(page);
      const wides: Record<string, number> = {};
      wides.catalog = await catalog(page);
      await open(page, "Oblíbené");
      wides.favorites = await width(page, ".favorites-grid .browse-item");
      await open(page, "Sledované");
      wides.newEpisodes = await width(page, ".following-new-episodes .resume-strip .browse-item");
      wides.following = await width(page, ".following-grid .browse-item");

      for (const [page, value] of Object.entries(posters)) expect(Math.abs(value - posterWidth), `poster on ${page}`).toBeLessThanOrEqual(1);
      for (const [page, value] of Object.entries(wides)) expect(Math.abs(value - wideWidth), `wide tile on ${page}`).toBeLessThanOrEqual(1);
      expect(wideWidth).toBeGreaterThan(posterWidth * 1.3);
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

  test("a lone library card is two tiles wide, not the whole row", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await save(page, { ...poster, tileSize: "medium" });
    const posterWidth = await home(page);
    await page.route("**/api/library/browse?*", (route) => route.fulfill({ json: {
      path: "", items: [{ kind: "library", path: "tile-scale", name: "Filmy", fileCount: 3, enabled: true }], total: 1, pending: false,
    } }));
    await open(page, "Knihovna");
    expect(Math.abs(await width(page, ".library-page .browse-grid .browse-item.library") - posterWidth * 2)).toBeLessThanOrEqual(2);
  });

  test("a phone held sideways sizes Home by the 16:9 tile it draws, whatever shape is saved", async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await save(page, { ...poster, tileSize: "medium" });
    const savedPoster = await home(page);
    await save(page, { ...wide, tileSize: "medium" });
    expect(Math.abs(await home(page) - savedPoster)).toBeLessThanOrEqual(1);
  });
});

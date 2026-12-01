import { expect, test, type Page } from "@playwright/test";
import { chooseCatalog } from "../catalog-picker";
import { goToView } from "../nav";

// One tile-size step is one tile across the pages. Home's strip shows the step's width
// exactly; a grid may only stretch a tile towards the next column, never shrink it.
// Before the shared scale the catalogue beside its panel drew medium posters at 126 px
// against Home's 208 px.

const defaults = { tileSize: "medium", homeTileShape: "wide", catalogTileShape: "poster", libraryTileShape: "poster" };

const save = async (page: Page, patch: Record<string, string>) => {
  expect((await page.request.patch("/api/settings", { data: patch })).ok()).toBe(true);
};

// A shelf swaps its placeholders for the loaded cards after it first shows, so the width counts once
// a card has been laid out.
const width = async (page: Page, selector: string) => {
  const measure = () => page.locator(selector).first().evaluate((element) => element.getBoundingClientRect().width);
  await expect.poll(measure).toBeGreaterThan(0);
  return measure();
};

const tileWidths = async (page: Page) => {
  await page.goto("/");
  await page.evaluate(() => localStorage.removeItem("tile-layout"));
  await page.reload();
  await goToView(page, "Domů");
  await expect(page.locator(".home-row .resume-strip .browse-item").first()).toBeVisible();
  const home = await width(page, ".home-row .resume-strip .browse-item");
  await goToView(page, "Katalog");
  await chooseCatalog(page, /Filmy/, "movie");
  await expect(page.locator(".poster-grid .poster-card").first()).toBeVisible();
  const catalog = await width(page, ".poster-grid .poster-card");
  await goToView(page, "Knihovna");
  await expect(page.locator(".library-page .browse-grid .browse-item").first()).toBeVisible();
  const library = await width(page, ".library-page .browse-grid .browse-item");
  return { home, catalog, library };
};

test.describe("tile scale", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "the scale is measured on the desktop window sizes set below");
  });
  test.afterEach(async ({ page }) => {
    await save(page, defaults);
  });

  for (const viewport of [1440, 1920]) for (const tileSize of ["medium", "xlarge"]) {
    test(`a ${tileSize} poster is the same tile on Home, in the catalogue and the library at ${viewport}px`, async ({ page }) => {
      await page.setViewportSize({ width: viewport, height: 900 });
      await page.goto("/");
      await save(page, { ...defaults, tileSize, homeTileShape: "poster" });
      const { home, catalog, library } = await tileWidths(page);
      for (const grid of [catalog, library]) {
        expect(grid).toBeGreaterThanOrEqual(home - 1);
        expect(grid).toBeLessThanOrEqual(home * 1.5 + 16);
      }
    });
  }

  test("the steps grow by a visible amount and a wide tile is wider than a poster", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    const homes: number[] = [];
    for (const tileSize of ["compact", "small", "medium", "large", "xlarge"]) {
      await save(page, { ...defaults, tileSize, homeTileShape: "poster" });
      homes.push((await tileWidths(page)).home);
    }
    for (let step = 1; step < homes.length; step++) expect(homes[step] / homes[step - 1]).toBeGreaterThan(1.12);
    await save(page, defaults);
    const wide = (await tileWidths(page)).home;
    expect(wide).toBeGreaterThan(homes[2] * 1.3);
  });
});

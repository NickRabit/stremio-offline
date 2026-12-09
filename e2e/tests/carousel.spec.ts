import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { forgetFilm } from "./film-progress";
import { goToView } from "./nav";

const seedFilm = (request: APIRequestContext) =>
  request.post("/api/progress", { data: { key: "movie:tt-e2e-movie", title: "Zkušební film", position: 30, duration: 600 } });

const mockOverflowingMovies = async (page: Page) => {
  await page.route("**/api/home**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== "/api/home" || !(url.searchParams.get("rows") ?? "").includes("catalog:")) return route.continue();
    const response = await route.fetch();
    const body = await response.json() as { rows: Record<string, { items?: Array<Record<string, unknown>> }> };
    // The fixture catalogue holds too few titles to overflow a row; repeating them does.
    for (const [id, row] of Object.entries(body.rows)) {
      const base = row.items?.[0];
      if (id.startsWith("catalog:") && base) row.items = Array.from({ length: 20 }, (_, index) => ({ ...base, key: `carousel:${index}` }));
    }
    await route.fulfill({ response, json: body });
  });
};

const filmsShelf = (page: Page) =>
  page.locator(".home-row", { has: page.getByRole("heading", { name: /Filmy/ }) });

const assertOverflows = async (strip: Locator) => {
  await expect.poll(() => strip.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
};

test.beforeEach(async ({ request }) => { await forgetFilm(request); });
test.afterEach(async ({ request }) => { await forgetFilm(request); });

test("drag scrolls Home without opening a title", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await mockOverflowingMovies(page);
  await page.goto("/");
  await goToView(page, "Domů");

  const shelf = filmsShelf(page);
  const strip = shelf.locator(".resume-strip");
  const art = shelf.locator(".browse-art").first();
  await expect(art).toBeVisible();
  await assertOverflows(strip);
  const shelfBox = await shelf.boundingBox();
  const artBox = await art.boundingBox();
  expect(shelfBox).not.toBeNull();
  expect(artBox).not.toBeNull();

  const startX = artBox!.x + artBox!.width / 2;
  const startY = artBox!.y + artBox!.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 300, startY, { steps: 10 });
  // Released below the shelf: no click lands on a card, and the next genuine one still must.
  await page.mouse.move(startX - 300, shelfBox!.y + shelfBox!.height + 200, { steps: 5 });
  await page.mouse.up();

  expect(await strip.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  await expect(page.locator(".catalogue-title-detail")).toHaveCount(0);

  await page.evaluate(() => new Promise((resolve) => window.setTimeout(resolve, 0)));
  await strip.evaluate((element) => { element.scrollLeft = 0; });
  await art.click();
  await expect(page.locator(".catalogue-title-detail")).toContainText("Zkušební film");
});

test("Home arrows follow the scrollable edges", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await mockOverflowingMovies(page);
  await page.goto("/");
  await goToView(page, "Domů");

  const shelf = filmsShelf(page);
  const strip = shelf.locator(".resume-strip");
  await expect(shelf.locator(".browse-art").first()).toBeVisible();
  await assertOverflows(strip);
  await strip.hover();
  const previous = shelf.locator(".carousel-arrow.previous");
  const next = shelf.locator(".carousel-arrow.next");
  await expect(next).toBeVisible();
  await expect(previous).toBeHidden();

  await next.click();
  await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  await expect(previous).toBeVisible();
});

test("the detail people strip drags without opening Search", async ({ page, request }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  expect((await seedFilm(request)).ok()).toBe(true);
  await page.route("**/api/meta/movie/*/extras*", async (route) => {
    const response = await route.fetch();
    const extras = await response.json() as Record<string, unknown>;
    await route.fulfill({
      response,
      json: {
        ...extras,
        people: Array.from({ length: 20 }, (_, index) => ({
          id: 10_000 + index,
          name: `Herec ${index + 1}`,
          role: "cast",
          character: `Postava ${index + 1}`,
        })),
      },
    });
  });
  await page.goto("/");
  await goToView(page, "Domů");
  const shelf = page.locator(".home-row", { has: page.getByRole("heading", { name: "Pokračovat ve sledování" }) });
  await shelf.locator(".browse-item", { hasText: "Zkušební film" }).getByRole("button").first().click();
  await expect(page.locator(".catalogue-title-detail")).toContainText("Zkušební film");

  const people = page.locator(".extras-row", { has: page.getByRole("heading", { name: /^Herci a tvůrci/ }) }).locator(".extras-strip");
  const person = people.locator(".person").first();
  await expect(person).toBeVisible();
  await people.scrollIntoViewIfNeeded();
  await assertOverflows(people);
  const box = await person.boundingBox();
  expect(box).not.toBeNull();
  const startX = box!.x + box!.width / 2;
  const startY = box!.y + box!.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX - 300, startY, { steps: 10 });
  await page.mouse.up();

  expect(await people.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  await page.evaluate(() => new Promise((resolve) => window.setTimeout(resolve, 0)));
  await expect(page.locator("main.view-search")).toHaveCount(0);
  await expect(page.locator(".catalogue-title-detail")).toBeVisible();
});

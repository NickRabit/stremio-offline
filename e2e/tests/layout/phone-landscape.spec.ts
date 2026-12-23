import { expect, test } from "@playwright/test";
import { chooseCatalog } from "../catalog-picker";
import { goToView } from "../nav";

test.beforeEach(({}, testInfo) => {
  test.skip(!testInfo.project.name.startsWith("mobile-landscape"), "a phone held sideways");
});

test("every page keeps the same margin beside the side menu", async ({ page }) => {
  await page.goto("/");
  const gaps: Record<string, number> = {};
  for (const name of ["Domů", "Knihovna", "Oblíbené", "Seznamy", "Stahování", "Nastavení"]) {
    await goToView(page, name);
    await expect(page.locator("main :is(h1, h2, .browse-panel, .panel, .home-row):visible").first()).toBeVisible();
    // The leftmost thing a page draws; some pages give their heading up on a screen this low.
    gaps[name] = await page.evaluate(() => {
      const rail = document.querySelector("aside.sidebar")!.getBoundingClientRect().right;
      const lefts = [...document.querySelectorAll("main :is(h1, h2, .browse-panel, .panel, .home-row)")]
        .map((element) => element.getBoundingClientRect()).filter((box) => box.width > 0 && box.height > 0).map((box) => box.left);
      return Math.round(Math.min(...lefts) - rail);
    });
  }
  const values = Object.values(gaps);
  expect(Math.min(...values), JSON.stringify(gaps)).toBeGreaterThanOrEqual(12);
  expect(Math.max(...values) - Math.min(...values), JSON.stringify(gaps)).toBeLessThanOrEqual(2);
});

test("a title opened from a scrolled page starts at its top", async ({ page }) => {
  await page.goto("/");
  await goToView(page, "Katalog");
  await chooseCatalog(page, /Filmy/, "movie");
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  const info = page.locator(".detail-panel .detail-info:visible");
  // The fixture catalogue is too short to scroll; a real one is not.
  await page.addStyleTag({ content: "main{min-height:1600px}" });
  await info.scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollBy(0, 40));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await info.evaluate((element: HTMLElement) => element.click());
  await expect(page.locator(".catalogue-title-detail, .title-detail").first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
});

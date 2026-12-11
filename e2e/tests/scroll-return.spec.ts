import { expect, test, type Locator } from "@playwright/test";
import { addonManifest } from "../../playwright.config";
import { catalogTrigger, chooseCatalog } from "./catalog-picker";
import { goToView } from "./nav";

// The Library entry always starts over, and the player gives the list back where it was left.
// The rotation cases live in rotation.spec.ts; these hold the plain desktop round trips.

const folders = (count: number) => Array.from({ length: count }, (_, index) => ({
  kind: "folder", path: `lib_test/folder-${index}`, name: `Složka ${index}`, fileCount: 2, size: 1024,
}));

test("the Library entry gives a scrolled listing back at the top", async ({ page }) => {
  await page.route("**/api/library/browse?**", async (route) => {
    const items = folders(120);
    await route.fulfill({ json: { path: "", items, total: items.length, pending: false } });
  });
  await page.goto("/");
  await goToView(page, "Knihovna");
  const listing = page.locator(".browse-scroll");
  await expect(listing.locator(".browse-item[data-path]").first()).toBeVisible();
  // The section's own restore chase runs for a moment after it opens.
  await page.waitForTimeout(1600);
  const room = await listing.evaluate((element) => element.scrollHeight - element.clientHeight);
  expect(room).toBeGreaterThan(400);
  await listing.evaluate((element) => { element.scrollTop = 400; });
  await expect.poll(() => listing.evaluate((element) => Math.round(element.scrollTop))).toBe(400);

  await goToView(page, "Katalog");
  await expect(listing).toHaveCount(0);
  await goToView(page, "Knihovna");
  await expect(listing.locator(".browse-item[data-path]").first()).toBeVisible();

  // The Library entry is the way back to the root from anywhere; nothing is remembered for it.
  await expect.poll(() => listing.evaluate((element) => Math.round(element.scrollTop))).toBe(0);
});

const ratioIn = (card: Locator) => card.evaluate((element) => {
  const list = element.closest<HTMLElement>(".poster-grid")!;
  return (element.getBoundingClientRect().top - list.getBoundingClientRect().top) / list.clientHeight;
});

test("closing the player gives the catalogue grid back at the title that was played", async ({ page }) => {
  await page.route("**/api/catalog?**", async (route) => {
    const response = await route.fetch();
    const items = await response.json();
    await route.fulfill({ json: Array.from({ length: 80 }, (_, index) => ({ ...items[0], id: `tt-e2e-scroll-${index}`, name: `Scroll ${index}` })) });
  });
  await page.route("**/api/meta/movie/tt-e2e-scroll-*", async (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop()!);
    await route.fulfill({ json: { id, type: "movie", name: `Scroll ${id.split("-").pop()}`, description: "Scroll return title" } });
  });
  await page.goto("/");
  await expect(catalogTrigger(page)).toBeVisible();
  await chooseCatalog(page, /Filmy/, "movie");

  const grid = page.locator(".poster-grid");
  await expect(grid.locator(".poster-card")).toHaveCount(80);
  const title = grid.getByRole("button", { name: /Scroll 55\b/ });
  await title.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await expect.poll(() => grid.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  const before = await ratioIn(title);

  await title.click();
  const detail = page.locator(".detail-panel");
  await expect(detail).toBeVisible();
  await detail.getByRole("button", { name: "Přehrát", exact: true }).click();
  const player = page.locator(".player-overlay");
  await expect(player).toBeVisible();
  // Whatever moves the grid while the player covers it must not decide where it comes back.
  await grid.evaluate((element) => { element.scrollTop = 0; });

  await player.getByRole("button", { name: "Zavřít přehrávač", exact: true }).click();
  await expect(player).toHaveCount(0);

  await expect(title).toBeInViewport();
  await expect.poll(async () => Math.abs((await ratioIn(title)) - before)).toBeLessThan(0.1);
});

test.describe("a source switch", () => {
  // Two sources the test browser can play, so the switch really happens.
  test.beforeEach(async ({ request }) => {
    await request.get(new URL("/proxy-control?mode=browser-pair", addonManifest).href);
  });
  test.afterEach(async ({ request }) => {
    await request.get(new URL("/proxy-control?mode=video", addonManifest).href);
  });

  test("switching the source in the player keeps the catalogue position it was opened from", async ({ page }) => {
    await page.route("**/api/catalog?**", async (route) => {
      const response = await route.fetch();
      const items = await response.json();
      await route.fulfill({ json: Array.from({ length: 80 }, (_, index) => ({ ...items[0], id: `tt-e2e-switch-${index}`, name: `Switch ${index}` })) });
    });
    await page.route("**/api/meta/movie/tt-e2e-switch-*", async (route) => {
      const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop()!);
      await route.fulfill({ json: { id, type: "movie", name: `Switch ${id.split("-").pop()}`, description: "Source switch title" } });
    });
    await page.goto("/");
    await expect(catalogTrigger(page)).toBeVisible();
    await chooseCatalog(page, /Filmy/, "movie");

    const grid = page.locator(".poster-grid");
    await expect(grid.locator(".poster-card")).toHaveCount(80);
    const title = grid.getByRole("button", { name: /Switch 55\b/ });
    await title.evaluate((element) => element.scrollIntoView({ block: "center" }));
    await expect.poll(() => grid.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    const before = await ratioIn(title);

    await title.click();
    const detail = page.locator(".detail-panel");
    await detail.getByRole("button", { name: "Přehrát", exact: true }).click();
    const player = page.locator(".player-overlay");
    await expect(player).toBeVisible();
    // A rotation under the player relays the grid out and clamps its offset; a switch made then
    // must not take that clamped layout for the place to come back to.
    await grid.evaluate((element) => { element.scrollTop = 0; });

    await player.dispatchEvent("pointermove");
    await page.getByRole("button", { name: "Zdroje", exact: true }).click();
    const rows = page.locator("#player-sources .player-source-list button");
    await expect.poll(() => rows.count()).toBeGreaterThan(1);
    const next = rows.and(page.locator('button[aria-pressed="false"]')).first();
    const key = await next.getAttribute("data-row-key");
    expect(key).toBeTruthy();
    await next.click();
    await expect(page.locator("#player-sources")).toHaveCount(0);
    await player.dispatchEvent("pointermove");
    const toggle = player.getByRole("button", { name: "Zdroje", exact: true });
    await toggle.click();
    await expect(rows.and(page.locator('button[aria-pressed="true"]')).first()).toHaveAttribute("data-row-key", key!);
    await toggle.click();

    await player.dispatchEvent("pointermove");
    await player.getByRole("button", { name: "Zavřít přehrávač", exact: true }).click();
    await expect(player).toHaveCount(0);

    await expect(title).toBeInViewport();
    await expect.poll(async () => Math.abs((await ratioIn(title)) - before)).toBeLessThan(0.1);
  });
});

test.describe("on a phone with titles opening the full detail", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test.beforeEach(async ({ request }) => {
    expect((await request.patch("/api/settings", { data: { catalogOpen: "detail", catalogTileShape: "wide" } })).ok()).toBe(true);
  });
  test.afterEach(async ({ request }) => {
    await request.patch("/api/settings", { data: { catalogOpen: "panel", catalogTileShape: "poster" } });
  });

  test("Back from the detail gives the catalogue grid back at the title that was opened", async ({ page }) => {
    await page.route("**/api/catalog?**", async (route) => {
      const response = await route.fetch();
      const items = await response.json();
      const skip = Number(new URL(route.request().url()).searchParams.get("skip") ?? 0);
      const page = skip >= 200 ? [] : Array.from({ length: 40 }, (_, index) => skip + index);
      await route.fulfill({ json: page.map((index) => ({ ...items[0], id: `tt-e2e-back-${index}`, name: `Back ${index}` })) });
    });
    await page.route("**/api/meta/movie/tt-e2e-back-*", async (route) => {
      const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop()!);
      await route.fulfill({ json: { id, type: "movie", name: `Back ${id.split("-").pop()}`, description: "Scroll return title" } });
    });
    await page.goto("/");
    await expect(catalogTrigger(page)).toBeVisible();
    await chooseCatalog(page, /Filmy/, "movie");

    const grid = page.locator(".poster-grid");
    await expect(grid.locator(".poster-card")).toHaveCount(40);
    // Scrolled in steps, as a thumb does: the toolbar folds and later pages arrive on the way down.
    const title = grid.getByRole("button", { name: /Back 60\b/ });
    const settledInView = async () => (await title.count()) > 0 && await title.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const list = element.closest<HTMLElement>(".poster-grid")!.getBoundingClientRect();
      return box.top > list.top + list.height * 0.3 && box.bottom < list.bottom;
    });
    for (let step = 0; step < 400 && !(await settledInView()); step++) {
      await grid.evaluate((element) => { element.scrollTop += 120; });
      await page.waitForTimeout(20);
    }
    await expect(page.locator(".catalog-view.catalog-compact")).toBeVisible();
    await page.waitForTimeout(500);
    const before = await ratioIn(title);

    await title.tap();
    await expect(page.locator(".catalogue-title-detail")).toContainText("Back 60");
    // The sources arrive while the detail is up, and Back follows once they are on screen.
    await expect(page.locator(".catalogue-title-detail").getByRole("button", { name: "Přehrát", exact: true }).first()).toBeEnabled({ timeout: 15000 });
    // The folded toolbar is part of the layout the position was taken in: if it comes back open,
    // folding it again moves the grid under the restored offset, and Safari carries the list off.
    await page.evaluate(() => {
      const seen = { unfolded: false };
      (window as unknown as { toolbarSeen: typeof seen }).toolbarSeen = seen;
      const check = () => {
        const view = document.querySelector(".catalog-view");
        if (view && !view.classList.contains("catalog-compact")) seen.unfolded = true;
      };
      new MutationObserver(check).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
    });
    await page.locator(".library-back").tap();
    await expect(page.locator(".catalogue-title-detail")).toHaveCount(0);

    await expect(title).toBeInViewport();
    await page.waitForTimeout(1600);
    expect(Math.abs((await ratioIn(title)) - before)).toBeLessThan(0.1);
    expect(await page.evaluate(() => (window as unknown as { toolbarSeen: { unfolded: boolean } }).toolbarSeen.unfolded)).toBe(false);
    await expect(page.locator(".catalog-view.catalog-compact")).toBeVisible();
  });
});

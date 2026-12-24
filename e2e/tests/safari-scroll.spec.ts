import { expect, test } from "@playwright/test";
import { chooseCatalog } from "./catalog-picker";
import { pickAddonStream } from "./catalog-sources";
import { forgetFilm } from "./film-progress";
import { goToView, menuItem, openSettingsSection } from "./nav";

test.beforeEach(async ({ request }) => { await forgetFilm(request); });

test("Safari landscape keeps document scrolling available and restores its position", async ({ page }) => {
  await page.goto("/");
  await goToView(page, "Nastavení");
  // A long section, so the document has room to scroll.
  await openSettingsSection(page, "Přehrávání a titulky");
  const main = page.locator(".app-shell > main");
  await expect(main).toHaveCSS("overflow-y", "visible");
  await expect(page.locator("body")).not.toHaveCSS("overflow-y", "hidden");
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeGreaterThan(350);
  // Wait for the section's asynchronous scroll restoration to finish.
  await page.waitForTimeout(1600);
  await page.evaluate(() => window.scrollTo(0, 350));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(350);
  await page.evaluate(() => window.scrollBy(0, -100));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(250);
  await page.getByRole("button", { name: "Katalog", exact: true }).click();
  await goToView(page, "Nastavení");
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(250);
  await goToView(page, "Nastavení");
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
});

test("Safari landscape sidebar accepts touch navigation from every page", async ({ page }) => {
  await page.goto("/");
  // isVisible below does not wait, so the shell has to be drawn before the first look at More.
  await expect(page.locator("aside.sidebar nav")).toBeVisible();
  for (const name of ["Nastavení", "Knihovna", "Stahování", "Statistiky", "Katalog"]) {
    const more = page.locator(".sidebar nav .nav-more");
    const behindMore = (await more.isVisible()) && !["Knihovna", "Stahování", "Katalog"].includes(name);
    // Following, Settings and Statistics sit behind More in this orientation; the
    // trigger carries the active state while one of them is open.
    const button = behindMore ? more : page.locator(".sidebar").getByRole("button", { name, exact: true });
    await expect(button).toBeInViewport();
    await button.tap();
    if (behindMore) await menuItem(page, name).tap();
    await expect(button).toHaveClass(/active/);
    await expect(page.locator(".app-shell > main")).toBeVisible();
    await expect(page.locator("body")).not.toHaveCSS("overflow-y", "hidden");
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  }
});

test("Safari holds overlay fullscreen until the first touch after a rotation", async ({ page }) => {
  await page.addInitScript(() => {
    const state = window as typeof window & { fullscreenAttempts?: number };
    state.fullscreenAttempts = 0;
    const request = () => {
      state.fullscreenAttempts = (state.fullscreenAttempts ?? 0) + 1;
      return Promise.resolve();
    };
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, get: () => true });
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { configurable: true, value: request });
  });
  const attempts = () => page.evaluate(() => (window as typeof window & { fullscreenAttempts?: number }).fullscreenAttempts ?? 0);
  await page.setViewportSize({ width: 390, height: 664 });
  await page.goto("/");
  await chooseCatalog(page, /Filmy/, "movie");
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  await pickAddonStream(page);
  await page.getByRole("button", { name: "Přehrát", exact: true }).click();
  await expect(page.locator(".player-overlay")).toBeVisible();
  // The fixture lasts two seconds, and a finished film closes the player before the tap below.
  await page.locator(".player-overlay video").evaluate((video: HTMLVideoElement) => video.pause());

  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.locator(".player-overlay.mobile-landscape")).toBeVisible();
  // A rotation carries no user activation, so the browser would reject a request made here.
  expect(await attempts()).toBe(0);

  await page.locator(".player-overlay").click({ position: { x: 420, y: 40 } });
  await expect.poll(attempts).toBe(1);
});

test("Safari leaves the player alone where no element fullscreen exists", async ({ page }) => {
  await page.addInitScript(() => {
    // What an iPhone actually offers: no element fullscreen, only the native video one.
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, get: () => false });
    const prototype = HTMLElement.prototype as unknown as Record<string, unknown>;
    delete prototype.requestFullscreen;
    delete prototype.webkitRequestFullscreen;
  });
  await page.setViewportSize({ width: 390, height: 664 });
  await page.goto("/");
  await chooseCatalog(page, /Filmy/, "movie");
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  await pickAddonStream(page);
  await page.getByRole("button", { name: "Přehrát", exact: true }).click();
  await expect(page.locator(".player-overlay")).toBeVisible();

  await page.setViewportSize({ width: 844, height: 390 });
  const overlay = page.locator(".player-overlay.mobile-landscape");
  await expect(overlay).toBeVisible();
  await overlay.click({ position: { x: 420, y: 40 } });
  // Our own overlay still covers the viewport, and the native player never takes over.
  await expect(overlay).toBeVisible();
  expect(await overlay.boundingBox()).toMatchObject({ width: 844, height: 390 });
  expect(await page.evaluate(() => {
    const video = document.querySelector(".player-host video") as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean } | null;
    return video?.webkitDisplayingFullscreen ?? false;
  })).toBe(false);
});

// The swipe has already shown the listing with its bar folded: a bar that is drawn once more and
// then slides away reads as a flash.
for (const [held, viewport] of [["upright", { width: 390, height: 664 }], ["sideways", { width: 844, height: 390 }]] as const) {
  test(`Safari's Back out of a title keeps the folded top bar away on a phone held ${held}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.route("**/api/catalog?**", async (route) => {
      const items = await (await route.fetch()).json();
      await route.fulfill({ json: Array.from({ length: 80 }, (_, index) => ({ ...items[0], id: `tt-e2e-fold-${index}`, name: `Fold ${index}` })) });
    });
    await page.route("**/api/meta/movie/tt-e2e-fold-*", async (route) => {
      const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop()!);
      await route.fulfill({ json: { id, type: "movie", name: `Fold ${id.split("-").pop()}`, description: "Fold return title" } });
    });
    await page.goto("/");
    await chooseCatalog(page, /Filmy/, "movie");
    const grid = page.locator(".poster-grid");
    await expect(grid.locator(".poster-card")).toHaveCount(80);
    for (const top of [100, 250, 400]) await grid.evaluate((element, value) => { element.scrollTop = value; }, top);
    await expect(page.locator(".catalog-view.catalog-compact")).toBeVisible();
    const bar = page.locator(".topbar");
    const bottom = () => bar.evaluate((element) => element.getBoundingClientRect().bottom);
    await expect.poll(bottom).toBeLessThanOrEqual(0);
    const resting = () => page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => null))));
    await resting();
    const listTop = await grid.evaluate((element) => Math.round(element.getBoundingClientRect().top));

    await grid.locator(".poster-card:not(.selected)").nth(12).click();
    await expect(page.locator(".detail-panel.mobile-open")).toBeVisible();
    await expect.poll(() => page.evaluate(() => Number(history.state?.inside ?? 0))).toBeGreaterThan(0);
    await resting();

    await page.evaluate(() => {
      const state = window as typeof window & { backFrames?: { bar: number; list: number | null }[] };
      window.addEventListener("popstate", () => {
        state.backFrames = [];
        const look = () => {
          const list = document.querySelector(".poster-grid");
          state.backFrames!.push({
            bar: Math.round(document.querySelector(".topbar")!.getBoundingClientRect().bottom),
            list: list && Math.round(list.getBoundingClientRect().top),
          });
          if (state.backFrames!.length < 40) requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      }, { once: true });
    });
    await page.goBack();
    const frames = () => page.evaluate(() => (window as typeof window & { backFrames?: { bar: number; list: number | null }[] }).backFrames ?? []);
    await expect.poll(async () => (await frames()).length).toBe(40);
    const seen = await frames();
    expect(Math.max(...seen.map((frame) => frame.bar))).toBeLessThanOrEqual(0);
    expect(seen.filter((frame) => frame.list !== listTop)).toEqual([]);
  });
}

import { expect, test, type Page } from "@playwright/test";
import { chooseCatalog, chooseScope } from "../catalog-picker";
import { goToView } from "../nav";

// Scrolling into the results folds the catalogue header at every window size. The owner found it
// standing over the scrolled grid on a landscape tablet (1000x850), where the fold was switched
// off, and folded but broken in an 800 px portrait window: the tops of the catalogue button and
// both icons cut off and the row ending half way across. Each size below is one of the layouts.

const SIZES: Array<[number, number]> = [
  [667, 375], // phone held sideways
  [798, 818], // portrait tablet, the owner's window
  [900, 700], // landscape between phone and tablet
  [1000, 850], // landscape tablet
  [1024, 450], // landscape tablet, low window
  [1440, 900], // desktop
];
const MANY = 60;

const items = (prefix: string) => Array.from({ length: MANY }, (_, index) => ({ id: `tt-fold-${index}`, type: "movie", name: `${prefix} ${index}` }));

/** Folds the header the way a viewer does, with the wheel over the results; a pull back keeps
 *  turning the wheel until the list is at its top. */
async function scrollResults(page: Page, deltaY: number) {
  const grid = page.locator(".poster-grid");
  const box = (await grid.boundingBox())!;
  // The top left corner: a notice in the middle of the bottom edge would take the wheel instead.
  await page.mouse.move(box.x + 12, box.y + 12);
  if (deltaY > 0) {
    for (let step = 0; step < 6; step++) await page.mouse.wheel(0, deltaY / 6);
    return;
  }
  await expect.poll(async () => {
    await page.mouse.wheel(0, -400);
    return grid.evaluate((element) => element.scrollTop);
  }).toBe(0);
}

type Control = { name: string; top: number; bottom: number; height: number; right: number };
async function foldedRow(page: Page) {
  return page.evaluate(() => {
    const bar = document.querySelector("main.view-catalog .filterbar")!;
    const view = document.querySelector("main.view-catalog .catalog-view")!.getBoundingClientRect();
    // The row ends where the header's column does: over both panels or over the results alone.
    const panel = document.querySelector(".catalog-head")!.getBoundingClientRect();
    const controls = [...bar.children].filter((child) => {
      const box = child.getBoundingClientRect();
      return box.width > 2 && box.height > 2 && !child.matches(".filter-note,.catalog-note");
    }).map((child) => {
      const box = child.getBoundingClientRect();
      return { name: child.className.toString().split(" ")[0] || child.tagName, top: box.top, bottom: box.bottom, height: box.height, right: box.right };
    });
    return { controls, clipTop: view.top, panelRight: panel.right };
  });
}

function expectTidy(row: { controls: Control[]; clipTop: number; panelRight: number }, label: string) {
  expect(row.controls.length, `${label}: the folded row keeps its controls`).toBeGreaterThan(1);
  for (const control of row.controls) {
    expect(control.top, `${label}: ${control.name} cut off at the top`).toBeGreaterThanOrEqual(row.clipTop - 0.5);
  }
  // The tabs carry their own underline; every other control on the row is one height and level.
  const sized = row.controls.filter((control) => !/filter-tabs|results-filter|catalog-type-switch/.test(control.name));
  const heights = sized.map((control) => control.height);
  expect(Math.max(...heights) - Math.min(...heights), `${label}: controls of one height (${JSON.stringify(sized)})`).toBeLessThanOrEqual(1);
  const middles = sized.map((control) => (control.top + control.bottom) / 2);
  expect(Math.max(...middles) - Math.min(...middles), `${label}: controls level`).toBeLessThanOrEqual(1.5);
  const end = Math.max(...row.controls.map((control) => control.right));
  expect(Math.abs(row.panelRight - end), `${label}: the row ends with the header's column`).toBeLessThanOrEqual(1.5);
}

for (const mode of ["browse", "search"] as const) {
  test(`the catalogue header folds and stays tidy while scrolling, ${mode}`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "the window sizes are set below");
    test.setTimeout(120_000);
    // The fixture addon answers with one title; the list needs enough of them to scroll.
    await page.route("**/api/catalog?*", (route) => route.fulfill({ json: items(mode === "search" ? "Zkušební" : "Film") }));
    const snapshot = { revision: 1, state: "complete", items: items("Zkušební seriál").map((item) => ({ ...item, type: "series" })), sources: 1, pending: 0, failed: 0, hasMore: false };
    await page.route("**/api/search/catalog", (route) => route.fulfill({ json: { id: "fold", snapshot } }));
    await page.route("**/api/search/catalog/*/poll", (route) => route.fulfill({ json: { changed: false, revision: 1 } }));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await goToView(page, "Katalog");
    if (mode === "browse") {
      await chooseCatalog(page, /Filmy/, "movie");
    } else {
      await chooseScope(page, /Seriály/, "series");
      const field = page.getByPlaceholder("Hledat v: E2E doplněk · Seriály…");
      await field.fill("Zkušební");
      await field.press("Enter");
      await expect(page.locator(".result-panel .panel-head.search-head")).toBeVisible();
    }
    await expect(page.locator(".poster-grid .poster-card")).toHaveCount(MANY);

    const view = page.locator("main.view-catalog .catalog-view");
    const fold = page.locator(".catalog-head .fold");
    for (const [width, height] of SIZES) {
      const label = `${mode} ${width}x${height}`;
      await page.setViewportSize({ width, height });
      await scrollResults(page, -2000);
      await expect(view, `${label}: open at the top`).not.toHaveClass(/catalog-compact/);
      // Opening holds the header for a moment, so a fling that brought it back does not fold it again.
      await page.waitForTimeout(400);

      await scrollResults(page, 600);
      await expect(view, `${label}: folds once scrolled`).toHaveClass(/catalog-compact/);
      await expect.poll(async () => (await fold.boundingBox())?.height ?? 0, { message: `${label}: the search bar folds away` }).toBeLessThanOrEqual(1);
      expectTidy(await foldedRow(page), label);

      await scrollResults(page, -2000);
      await expect(view, `${label}: back at the top it opens again`).not.toHaveClass(/catalog-compact/);
    }
  });
}

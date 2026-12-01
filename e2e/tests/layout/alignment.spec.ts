import { expect, test, type Page } from "@playwright/test";
import { catalogTrigger, chooseCatalog } from "../catalog-picker";

// The catalogue header used to size itself by the window while the panels below it sized
// themselves by the space left over, so the two only lined up at one width by accident. These
// check the relationships rather than the pixels, so they hold in every viewport.

const EDGE = 2;

const openCatalog = async (page: Page) => {
  await page.goto("/");
  await expect(catalogTrigger(page)).toBeVisible();
  await page.waitForTimeout(150);
};

const edges = (page: Page) => page.evaluate(() => {
  const right = (selector: string) => {
    const element = document.querySelector(selector);
    return element ? element.getBoundingClientRect().right : null;
  };
  const bar = document.querySelector<HTMLElement>(".filterbar");
  const controls = [...(bar?.children ?? [])]
    .filter((child) => child.getBoundingClientRect().width > 0);
  const top = (selector: string) => document.querySelector(selector)?.getBoundingClientRect().top ?? null;
  return {
    tablet: document.documentElement.dataset.viewport?.split(" ").includes("catalog-tablet") ?? false,
    searchTop: top(".searchbar"),
    detailTop: top(".detail-panel"),
    controlMiddles: controls.filter((c) => !c.matches(".filter-note")).map((c) => { const box = c.getBoundingClientRect(); return Math.round(box.top + box.height / 2); }),
    search: right(".searchbar"),
    filters: right(".filterbar"),
    results: right(".result-panel"),
    detail: right(".detail-panel"),
    detailLeft: document.querySelector(".detail-panel")?.getBoundingClientRect().left ?? null,
    detailWidth: document.querySelector(".detail-panel")?.getBoundingClientRect().width ?? 0,
    trigger: right(".filterbar>.catalog-trigger"),
    lastControl: controls.length ? Math.max(...controls.map((c) => c.getBoundingClientRect().right)) : null,
    filterHeight: bar ? bar.getBoundingClientRect().height : 0,
    tallestControl: controls.length ? Math.max(...controls.map((c) => c.getBoundingClientRect().height)) : 0,
    filtersAreOneLine: bar ? getComputedStyle(bar).display === "flex" : false,
    clipped: [...(bar?.querySelectorAll("select") ?? [])]
      .filter((select) => select.scrollWidth > select.clientWidth + 1)
      .map((select) => select.value),
  };
});

// Landscape tablets and short laptop windows (`catalog-tablet` in ui-scale.ts) put the detail beside the search.
const TABLET_PROJECTS = ["tablet-landscape", "desktop-short"];

test("the search bar ends with the sources panel", async ({ page }, testInfo) => {
  test.skip(TABLET_PROJECTS.includes(testInfo.project.name), "a landscape tablet keeps the search over the results; the next test covers it");
  await openCatalog(page);
  const { search, detail, results } = await edges(page);
  // One column or two, the search bar reaches the far edge of the content, which is the
  // sources panel where there is one beside the results.
  expect(Math.abs(search! - Math.max(detail!, results!))).toBeLessThanOrEqual(EDGE);
});

test("a landscape tablet runs the detail beside the search, each toolbar on one row", async ({ page }, testInfo) => {
  test.skip(!TABLET_PROJECTS.includes(testInfo.project.name), "only the landscape tablet layout");
  await openCatalog(page);
  const { tablet, search, results, searchTop, detailTop, controlMiddles } = await edges(page);
  expect(Math.abs(detailTop! - searchTop!), "the detail starts level with the search").toBeLessThanOrEqual(EDGE);
  expect(Math.abs(search! - results!), "the search ends with the results panel").toBeLessThanOrEqual(EDGE);
  expect(tablet, "the viewport is marked catalog-tablet").toBe(true);
  // Touch layouts make some controls taller, so the row is judged by their middles.
  expect(Math.max(...controlMiddles) - Math.min(...controlMiddles), "filter controls on one row").toBeLessThanOrEqual(EDGE);

  await chooseCatalog(page, /Filmy/, "movie");
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  const detail = page.locator(".detail-panel");
  await expect(detail.locator(".stream-list button").first()).toBeVisible();
  const layout = await detail.evaluate((panel) => {
    const box = (selector: string) => panel.querySelector(selector)!.getBoundingClientRect();
    const filters = [...panel.querySelectorAll(".stream-filters label")].map((label) => { const r = label.getBoundingClientRect(); return Math.round(r.top + r.height / 2); });
    return {
      panel: panel.getBoundingClientRect(),
      hero: box(".hero"),
      list: box(".stream-list"),
      filterTops: filters,
    };
  });
  // The head used to take most of a short panel and leave the list a single row.
  expect(layout.hero.height, "the title head takes less than half the panel").toBeLessThan(layout.panel.height * 0.45);
  expect(layout.list.height, "room for several sources").toBeGreaterThanOrEqual(180);
  expect(Math.max(...layout.filterTops) - Math.min(...layout.filterTops), "source filters on one row").toBeLessThanOrEqual(EDGE);
});

test("the narrowest landscape tablet keeps the filters on one row with the menu expanded", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "tablet-landscape", "one tablet project is enough for the narrow end");
  await page.setViewportSize({ width: 981, height: 744 });
  await openCatalog(page);
  const expand = page.getByRole("button", { name: "Rozbalit menu" });
  if (await expand.isVisible()) await expand.click();
  await expect(page.getByRole("button", { name: "Sbalit menu" })).toBeVisible();
  // The menu animates open; wait until the results column has settled at its new width.
  await expect.poll(async () => { const { lastControl, results } = await edges(page); return lastControl! - results!; }).toBeLessThanOrEqual(EDGE);
  const { controlMiddles, lastControl, results } = await edges(page);
  expect(Math.max(...controlMiddles) - Math.min(...controlMiddles), "filter controls on one row").toBeLessThanOrEqual(EDGE);
  expect(lastControl!, "last filter control inside the results column").toBeLessThanOrEqual(results! + EDGE);
});

// Beside the sources panel the row spans both panels and splits where they do: the catalogue
// button ends with the results, the rest of the row ends with the sources. Elsewhere (a phone, a
// portrait tablet, the landscape tablet's own layout) it keeps to the results column.
test("the filter row splits where the panels do", async ({ page }) => {
  await openCatalog(page);
  const { tablet, filters, results, detail, detailLeft, detailWidth, trigger, lastControl } = await edges(page);
  if (!tablet && detailWidth > 0 && detailLeft! > results!) {
    expect(Math.abs(trigger! - results!), "catalogue button against the results panel").toBeLessThanOrEqual(EDGE);
    expect(Math.abs(filters! - detail!), "filter bar against the sources panel").toBeLessThanOrEqual(EDGE);
    expect(Math.abs(lastControl! - detail!), "last filter control against the sources panel").toBeLessThanOrEqual(EDGE);
    return;
  }
  expect(Math.abs(filters! - results!), "filter bar against the results panel").toBeLessThanOrEqual(EDGE);
  expect(Math.abs(lastControl! - results!), "last filter control against the results panel").toBeLessThanOrEqual(EDGE);
});

test("the filter row keeps to two lines without truncating a control", async ({ page }) => {
  await openCatalog(page);
  const { filtersAreOneLine, filterHeight, tallestControl, clipped } = await edges(page);
  test.skip(!filtersAreOneLine, "narrow viewports stack the filters with their labels above");
  // Type and catalogue on one line, genre, sort and tile shape on the next.
  expect(filterHeight, "filter controls wrapped onto a third line").toBeLessThanOrEqual(tallestControl * 2 + 12);
  expect(clipped, "filter selects with their text cut off").toEqual([]);
});

test("the footer buttons fill their panel and keep their captions", async ({ page }) => {
  await openCatalog(page);
  await chooseCatalog(page, /Filmy/, "movie");
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  await expect(page.locator(".source-footer .actions button").first()).toBeVisible();

  const footer = await page.evaluate(() => {
    const actions = document.querySelector<HTMLElement>(".source-footer .actions")!;
    const box = actions.getBoundingClientRect();
    const buttons = [...actions.children].map((button) => ({
      label: button.textContent?.trim() ?? "",
      rect: button.getBoundingClientRect(),
      clipped: button.scrollWidth > button.clientWidth + 1,
    }));
    return {
      left: box.left,
      right: box.right,
      firstLeft: Math.min(...buttons.map((b) => b.rect.left)),
      lastRight: Math.max(...buttons.map((b) => b.rect.right)),
      clipped: buttons.filter((b) => b.clipped).map((b) => b.label),
      rows: new Set(buttons.map((b) => Math.round(b.rect.top))).size,
      tallest: Math.max(...buttons.map((b) => b.rect.height)),
      shortest: Math.min(...buttons.map((b) => b.rect.height)),
    };
  });

  expect(Math.abs(footer.firstLeft - footer.left), "a gap at the left of the row").toBeLessThanOrEqual(EDGE);
  expect(Math.abs(footer.lastRight - footer.right), "a gap at the right of the row").toBeLessThanOrEqual(EDGE);
  expect(footer.clipped, "buttons with their caption cut off").toEqual([]);
  // A caption broken over two lines makes one button taller than the rest; the row splits
  // into two rows of whole buttons instead when the captions no longer fit side by side.
  expect(footer.tallest - footer.shortest, "buttons of unequal height").toBeLessThanOrEqual(1);
  expect(footer.rows, "the footer used more than two rows").toBeLessThanOrEqual(2);
});

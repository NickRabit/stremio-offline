import { expect, test } from "@playwright/test";
import { chooseScope, scopeTrigger } from "../catalog-picker";
import { openSettings } from "../nav";

test("catalogue search controls fit every supported viewport", async ({ page }) => {
  await page.goto("/");
  await chooseScope(page, /Seriály/, "series");
  const field = page.getByPlaceholder("Hledat v: E2E doplněk · Seriály…");
  await field.fill("Zkušební");
  await field.press("Enter");

  await expect(page.getByRole("button", { name: /Zkušební seriál/ })).toBeVisible();
  const results = page.getByRole("group", { name: "Ve výsledcích" });
  await expect(results.getByRole("button", { name: "Filmy" })).toBeDisabled();
  await expect(page.getByText("typ určuje katalog", { exact: true })).toBeVisible();
  const selected = results.getByRole("button", { name: "Seriály", pressed: true });
  const selectedBox = (await selected.boundingBox())!;
  const resultsBox = (await results.boundingBox())!;
  expect(selectedBox.y + selectedBox.height).toBeLessThanOrEqual(resultsBox.y + resultsBox.height);
  const viewport = page.viewportSize()!;
  const scope = scopeTrigger(page);
  // A phone submits from its keyboard and keeps the row for results; wider screens keep the button.
  const submit = page.getByRole("button", { name: "Vyhledat" });
  if (viewport.width <= 700) await expect(submit).toBeHidden();
  const cancel = page.getByRole("button", { name: "Zrušit" });
  for (const control of [scope, ...(viewport.width <= 700 ? [] : [submit]), cancel, results]) {
    const box = await control.boundingBox();
    expect(box).toBeTruthy();
    expect(box!.x).toBeGreaterThanOrEqual(-1);
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width + 1);
  }
  const width = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth }));
  expect(width.page).toBeLessThanOrEqual(width.viewport + 1);
});

test("global search setting remains readable and touchable", async ({ page }, testInfo) => {
  await page.goto("/");
  await openSettings(page, "Doplňky");
  const card = page.locator(".addon-card").filter({ hasText: "E2E doplněk" });
  await card.getByRole("button", { name: "Upravit doplněk" }).click();

  const dialog = page.getByRole("dialog", { name: "Upravit doplněk" });
  const section = dialog.locator("details.addon-edit-section")
    .filter({ has: dialog.getByRole("heading", { name: "Chování", exact: true }) });
  await section.locator("summary").click();
  const setting = dialog.locator(".library-check", { hasText: "Zahrnout do společného hledání" });
  const toggle = setting.getByRole("checkbox", { name: "Zahrnout do společného hledání" });
  await expect(setting).toBeVisible();
  await expect(toggle).toBeChecked();
  const viewport = page.viewportSize()!;
  const box = (await setting.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
  if (testInfo.project.use.hasTouch) {
    const switchBox = (await toggle.locator("xpath=..").locator("span").boundingBox())!;
    expect(switchBox.width).toBeGreaterThanOrEqual(24);
    expect(switchBox.height).toBeGreaterThanOrEqual(24);
  }
});

// The owner found the search header scattered in a 786 px window: the scope under the field, Search
// alone at the right and Cancel on a row of its own, with a two-line scope badge on a phone.
test("catalogue search header keeps its controls in tidy rows", async ({ page }, testInfo) => {
  if (testInfo.project.name === "desktop") await page.setViewportSize({ width: 786, height: 821 });
  await page.goto("/");
  await chooseScope(page, /Seriály/, "series");
  const field = page.getByPlaceholder("Hledat v: E2E doplněk · Seriály…");
  await field.fill("Zkušební");
  await field.press("Enter");
  await expect(page.getByRole("button", { name: /Zkušební seriál/ })).toBeVisible();

  const viewport = page.viewportSize()!;
  const box = async (locator: ReturnType<typeof page.locator>) => (await locator.boundingBox())!;
  const scope = await box(scopeTrigger(page));
  const cancel = await box(page.getByRole("button", { name: "Zrušit" }));
  const submit = page.getByRole("button", { name: "Vyhledat" });
  // Whatever wraps below the field shares one row: same top, same height.
  // A phone folds Cancel into the field and submits from its keyboard, so only the scope is left.
  for (const other of viewport.width <= 700 ? [] : [cancel, await box(submit)]) {
    if (Math.abs(other.y - scope.y) > scope.height) continue; // a wide window keeps them beside the field
    expect(Math.abs(other.y - scope.y), "scope, Search and Cancel on one row").toBeLessThanOrEqual(1);
    expect(Math.abs(other.height - scope.height), "scope, Search and Cancel equally tall").toBeLessThanOrEqual(1);
  }
  if (viewport.width > 700 && viewport.width <= 980 && viewport.height > 500) {
    expect(Math.abs(cancel.y - scope.y), "Cancel beside the scope, not on a row of its own").toBeLessThanOrEqual(1);
  }

  // The view options beside the result tabs are one size.
  const bar = page.locator("main.view-catalog .filterbar");
  const sort = await box(bar.locator("label select"));
  const shape = await box(bar.locator(".shape-toggle"));
  expect(Math.abs(sort.y - shape.y), "sorting and tile shape level").toBeLessThanOrEqual(1);
  expect(Math.abs(sort.height - shape.height), "sorting and tile shape equally tall").toBeLessThanOrEqual(1);

  // The searched-scope badge, where shown, stays on one line and the heading shows the whole query.
  const badge = bar.locator(".scope-badge");
  if (await badge.isVisible()) expect((await box(badge)).height, "scope badge on one line").toBeLessThan(32);
  const heading = page.locator(".result-panel .panel-head h3");
  expect(await heading.evaluate((element) => element.scrollWidth <= element.clientWidth + 1), "search heading not cut").toBe(true);
});

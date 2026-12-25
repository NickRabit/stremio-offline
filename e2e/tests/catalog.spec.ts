import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { addonManifest } from "../../playwright.config";
import { catalogTrigger, chooseCatalog, chooseScope } from "./catalog-picker";
import { reload } from "./nav";

const delayCatalog = (request: APIRequestContext, catalog: string, ms: number) =>
  request.get(new URL(`/catalog-delay?catalog=${encodeURIComponent(catalog)}&ms=${ms}`, addonManifest).href);

const openCatalog = async (page: Page, label: RegExp) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Katalog", exact: true }).click();
  await chooseCatalog(page, label, /seri/i.test(label.source) ? "series" : "movie");
};

test.describe("catalog", () => {
  test.afterEach(async ({ request }) => {
    await delayCatalog(request, "e2e-movies", 0);
    await delayCatalog(request, "e2e-series", 0);
  });

  test("browses a catalog and opens a movie detail", async ({ page }) => {
    await openCatalog(page, /Filmy/);

    const poster = page.getByRole("button", { name: /Zkušební film/ });
    await expect(poster).toBeVisible();
    await poster.click();

    const detail = page.locator(".detail-panel");
    await expect(detail.getByRole("heading", { name: "Zkušební film" })).toBeVisible();
    await expect(detail).toContainText("Film, který existuje jen pro testy.");
    await expect(detail.locator(".pill")).toHaveText("Film");
  });

  test("search narrows the results", async ({ page }) => {
    await page.goto("/");
    await page.getByPlaceholder("Hledat ve všech doplňcích naráz…").fill("seriál");
    await page.getByRole("button", { name: "Vyhledat" }).click();

    await expect(page.getByRole("button", { name: /Zkušební seriál/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Zkušební film/ })).toHaveCount(0);
  });

  test("a fast catalogue paints before a slow one answers", async ({ page, request }) => {
    await delayCatalog(request, "e2e-series", 8_000);
    await page.goto("/");
    await page.getByPlaceholder("Hledat ve všech doplňcích naráz…").fill("Zkušební");
    await page.getByRole("button", { name: "Vyhledat" }).click();

    await expect(page.getByRole("button", { name: /Zkušební film/ })).toBeVisible({ timeout: 2_000 });
    await expect(page.getByRole("button", { name: /Zkušební seriál/ })).toBeVisible({ timeout: 15_000 });
  });

  // The debounce fires on its own; nothing is clicked, so this also guards that the timer
  // survives the browser's own event handling.
  test("searches while typing, without pressing Search", async ({ page }) => {
    await page.goto("/");
    await page.getByPlaceholder("Hledat ve všech doplňcích naráz…").fill("Zkušební");

    await expect(page.getByRole("heading", { name: "Hledání: Zkušební" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Zkušební seriál/ })).toBeVisible();
  });

  // Only a search somebody acted on is remembered; it then comes back as a suggestion.
  test("offers a submitted search again from the history", async ({ page }) => {
    await page.goto("/");
    const box = page.getByRole("combobox", { name: "Hledat ve všech doplňcích naráz…" });
    await box.fill("Zkušební");
    await box.press("Enter");
    await expect(page.getByRole("heading", { name: "Hledání: Zkušební" })).toBeVisible();

    await page.getByRole("button", { name: "Zrušit" }).click();
    await box.focus();
    const recent = page.getByRole("listbox", { name: "Návrhy" }).getByRole("option", { name: /Zkušební/ }).first();
    await expect(recent).toContainText("Nedávné hledání");
    await recent.click();
    await expect(page.getByRole("heading", { name: "Hledání: Zkušební" })).toBeVisible();
  });

  test("removes one search from the history without running it", async ({ page }) => {
    await page.goto("/");
    const box = page.getByRole("combobox", { name: "Hledat ve všech doplňcích naráz…" });
    await box.fill("seriál");
    await box.press("Enter");
    await expect(page.getByRole("heading", { name: "Hledání: seriál" })).toBeVisible();

    await page.getByRole("button", { name: "Zrušit" }).click();
    await box.focus();
    const suggestions = page.getByRole("listbox", { name: "Návrhy" });
    const recent = suggestions.getByRole("option", { name: /^seriál/ });
    await expect(recent).toContainText("Nedávné hledání");
    await recent.getByRole("button", { name: "Odebrat z historie" }).click();
    await expect(recent).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Hledání: seriál" })).toHaveCount(0);
    await reload(page);
    await box.focus();
    await expect(page.getByRole("listbox", { name: "Návrhy" }).getByRole("option", { name: /^seriál/ })).toHaveCount(0);
  });

  test("searches inside one selected catalogue", async ({ page }) => {
    await page.goto("/");
    await chooseScope(page, /Seriály/, "series");
    await page.getByPlaceholder("Hledat v: E2E doplněk · Seriály…").fill("Zkušební");
    await page.getByRole("button", { name: "Vyhledat" }).click();

    await expect(page.getByRole("button", { name: /Zkušební seriál/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Zkušební film/ })).toHaveCount(0);
    // The locked filter offers exactly the catalogue's own type, so it can never
    // claim a type the search is not using.
    const type = page.getByRole("group", { name: "Ve výsledcích" });
    await expect(type.getByRole("button", { name: "Seriály" })).toHaveAttribute("aria-pressed", "true");
    await expect(type.getByRole("button", { name: "Vše" })).toBeDisabled();
    await expect(type.getByRole("button", { name: "Filmy" })).toBeDisabled();
  });

  test("a catalogue picked for searching is the one left on screen", async ({ page }) => {
    await page.goto("/");
    const requests: string[] = [];
    page.on("request", (request) => { if (request.url().includes("/api/catalog?")) requests.push(request.url()); });

    await chooseScope(page, /Seriály/, "series");

    const browse = catalogTrigger(page);
    await expect(browse).toContainText("Seriály");
    await expect(page.getByRole("button", { name: /Zkušební seriál/ })).toBeVisible();
    // The catalogue behind the scope is fetched once, not once for the scope and
    // again for the picker that followed it.
    expect(requests.filter((url) => url.includes("e2e-series"))).toHaveLength(1);

    await page.getByPlaceholder("Hledat v: E2E doplněk · Seriály…").fill("Zkušební");
    await page.getByRole("button", { name: "Vyhledat" }).click();
    await expect(page.getByRole("button", { name: /Zkušební seriál/ })).toBeVisible();

    await page.getByRole("button", { name: "Zrušit" }).click();
    await expect(browse).toContainText("Seriály");
    await expect(page.getByRole("button", { name: /Zkušební seriál/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Zkušební film/ })).toHaveCount(0);
  });

  test("a search with no match says so instead of showing an empty grid", async ({ page }) => {
    await page.goto("/");
    await page.getByPlaceholder("Hledat ve všech doplňcích naráz…").fill("nic-takoveho-neexistuje");
    await page.getByRole("button", { name: "Vyhledat" }).click();

    await expect(page.getByText("Nic se nenašlo")).toBeVisible();
  });

  test("lists episodes of a series and loads sources for one", async ({ page }) => {
    await openCatalog(page, /Seriály/);
    await page.getByRole("button", { name: /Zkušební seriál/ }).click();

    const detail = page.locator(".detail-panel");
    await expect(detail.getByRole("heading", { name: "Epizody" })).toBeVisible();
    await detail.getByRole("combobox", { name: "Série" }).selectOption("1");
    await expect(detail.getByRole("button", { name: /První díl/ })).toBeVisible();

    await detail.getByRole("button", { name: /První díl/ }).click();
    // The chosen episode heads the source list in place of a "Sources" heading.
    await expect(detail.locator(".sources .episode-current")).toContainText("První díl");
    await expect(detail.getByRole("button", { name: /E2E 1080p/ })).toBeVisible();

    await detail.getByRole("button", { name: "Změnit" }).click();
    await expect(detail.getByRole("heading", { name: "Epizody" })).toBeVisible();
    await expect(detail.locator(".sources")).toHaveCount(0);
    await expect(detail.getByRole("button", { name: /E2E 1080p/ })).toHaveCount(0);
  });

  test("orders and filters the sources of a movie", async ({ page }) => {
    await openCatalog(page, /Filmy/);
    await page.getByRole("button", { name: /Zkušební film/ }).click();

    const detail = page.locator(".detail-panel");
    // Opening a movie fetches its sources on its own; only a series waits for a
    // pick, so there is no button to press here.
    await expect(detail.getByRole("heading", { name: "Zdroje" })).toBeVisible();

    const sources = detail.locator(".stream-list button");
    await expect(sources).toHaveCount(2);
    // Preferred language is Czech by default, so the Czech source leads.
    await expect(sources.first()).toContainText("E2E 1080p");

    await detail.getByRole("combobox", { name: "Řazení" }).selectOption("size-asc");
    await expect(sources.first()).toContainText("E2E 720p");

    await detail.getByRole("combobox", { name: "Jazyk" }).selectOption("en");
    await expect(sources).toHaveCount(1);
    await expect(sources.first()).toContainText("E2E 720p");
  });
});

test("a catalogue tile's menu shows on hover and opens from the keyboard", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Katalog", exact: true }).click();
  const tile = page.locator(".poster-card").first();
  await expect(tile).toBeVisible();
  const menu = tile.locator(".browse-menu");
  await tile.hover();
  await expect(menu).toHaveCSS("opacity", "1");
  await page.mouse.move(0, 0);
  await tile.focus();
  await page.keyboard.press("Shift+F10");
  await expect(tile).toHaveAttribute("aria-expanded", "true");
  await expect(tile.locator(".browse-actions")).toBeVisible();
  await expect(menu).toHaveCSS("opacity", "1");
});

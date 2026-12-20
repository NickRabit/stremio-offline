import { expect, test, type Page } from "@playwright/test";
import { chooseCatalog } from "./catalog-picker";
import { openSettingsSection } from "./nav";

/**
 * Away from home the source lists start on the away order and Play's pick follows it; at home
 * nothing changes. The browser in the e2e runs on the home network, so "away" is the server's
 * answer rewritten: /api/network and the x-network header of the source listing.
 */
const pretendAway = async (page: Page) => {
  await page.route("**/api/network", (route) => route.fulfill({ json: { away: true }, headers: { "cache-control": "private, no-store" } }));
  await page.route("**/api/streams/**", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), "x-network": "away" } });
  });
};

const openFilm = async (page: Page) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Katalog", exact: true }).click();
  await chooseCatalog(page, /Filmy/, "movie");
  await page.getByRole("button", { name: /Zkušební film/ }).click();
  const detail = page.locator(".detail-panel");
  await expect(detail.getByRole("heading", { name: "Zdroje" })).toBeVisible();
  return detail;
};

test.beforeEach(async ({ page }) => {
  // This device: the largest file first at home, the smallest away.
  await page.addInitScript(() => {
    localStorage.setItem("device-stream-sort", "size-desc");
    localStorage.setItem("device-stream-sort-away", "size-asc");
  });
});

test("at home the list and the pick keep the home order", async ({ page }) => {
  const detail = await openFilm(page);
  await expect(detail.getByRole("combobox", { name: "Řazení" })).toHaveValue("size-desc");
  const sources = detail.locator(".stream-list button");
  await expect(sources.first()).toContainText("E2E 1080p");
  await expect(detail.locator(".stream-list button.selected")).toContainText("E2E 1080p");
  await expect(detail.getByText(/^Mimo domov:/)).toHaveCount(0);
});

test("away from home the list starts on the away order and picks its first source", async ({ page }) => {
  await pretendAway(page);
  const detail = await openFilm(page);
  await expect(detail.getByRole("combobox", { name: "Řazení" })).toHaveValue("size-asc");
  const sources = detail.locator(".stream-list button");
  await expect(sources.first()).toContainText("E2E 720p");
  await expect(detail.locator(".stream-list button.selected")).toContainText("E2E 720p");
  await expect(detail.getByText(/^Mimo domov:/)).toBeVisible();

  // A sort the viewer picks in the list is theirs: the note goes, the order stays.
  await detail.getByRole("combobox", { name: "Řazení" }).selectOption("size-desc");
  await expect(sources.first()).toContainText("E2E 1080p");
  await expect(detail.getByText(/^Mimo domov:/)).toHaveCount(0);
});

test("settings offer the away orders and say where the device is", async ({ page }) => {
  await pretendAway(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Nastavení", exact: true }).click();
  await openSettingsSection(page, "Zdroje a stahování");
  await expect(page.getByRole("combobox", { name: "Mimo domácí síť", exact: true })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Mimo domácí síť na tomto zařízení", exact: true })).toHaveValue("size-asc");
  await expect(page.getByText("Toto zařízení je teď mimo domácí síť.")).toBeVisible();
});

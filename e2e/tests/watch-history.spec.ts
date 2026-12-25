import { expect, test, type Page } from "@playwright/test";
import { chooseCatalog } from "./catalog-picker";
import { reload } from "./nav";

const openFullDetail = async (page: Page) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Katalog", exact: true }).click();
  await chooseCatalog(page, /Seriály/, "series");
  await page.getByRole("button", { name: /Zkušební seriál/ }).click();
  await page.locator(".detail-panel").getByRole("button", { name: /První díl/ }).click();
  await page.locator(".detail-panel .detail-info:visible").click();
  const detail = page.locator("main.view-title-detail");
  await expect(detail).toBeVisible();
  return detail;
};

test("watched marks survive a reload and can clear the whole series", async ({ page }) => {
  let detail = await openFullDetail(page);
  const menuTrigger = detail.getByRole("button", { name: "Označení zhlédnutí", exact: true });
  await menuTrigger.click();
  const menu = page.getByRole("menu", { name: "Označení zhlédnutí" });
  await menu.getByRole("menuitem", { name: "Označit 1. sérii jako zhlédnutou", exact: true }).click();

  const rows = detail.locator(".catalogue-episodes .episode-list button");
  const first = rows.filter({ hasText: "První díl" });
  const second = rows.filter({ hasText: "Druhý díl" });
  await expect(first.locator(".episode-watched")).toBeVisible();
  await expect(second.locator(".episode-watched")).toBeVisible();

  await reload(page);
  detail = await openFullDetail(page);
  await expect(detail.locator(".catalogue-episodes .episode-list button").filter({ hasText: "První díl" }).locator(".episode-watched")).toBeVisible();
  await expect(detail.locator(".catalogue-episodes .episode-list button").filter({ hasText: "Druhý díl" }).locator(".episode-watched")).toBeVisible();

  await detail.getByRole("button", { name: "Označení zhlédnutí", exact: true }).click();
  await page.getByRole("menu", { name: "Označení zhlédnutí" })
    .getByRole("menuitem", { name: "Označit celý seriál jako nezhlédnutý", exact: true }).click();
  await expect(detail.locator(".catalogue-episodes .episode-list .episode-watched")).toHaveCount(0);
});

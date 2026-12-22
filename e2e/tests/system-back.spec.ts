import { expect, test } from "@playwright/test";

test("the browser's Back closes one thing at a time and leaves only from Home", async ({ page }) => {
  await page.goto("/");
  const nav = page.locator("aside.sidebar nav");
  // This account starts in the catalogue, and an application may be left from the page it opened on.
  await nav.getByRole("button", { name: "Domů", exact: true }).click();
  await expect(page.locator("main.view-home")).toBeVisible();
  await nav.getByRole("button", { name: "Katalog", exact: true }).click();
  await expect(page.locator("main.view-catalog")).toBeVisible();
  await page.locator(".poster-card").first().click();
  const list = page.locator(".detail-panel .list-chip:visible").first();
  await list.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect.poll(() => page.evaluate(() => Boolean(history.state?.inside))).toBe(true);

  await page.goBack();
  await expect(dialog).toBeHidden();
  await expect(list).toBeVisible();
  await page.goBack();
  await expect(page.locator("main.view-home")).toBeVisible();
  await expect(page.locator(".detail-panel")).toBeHidden();
  await expect.poll(() => page.evaluate(() => Boolean(history.state?.inside))).toBe(false);
});

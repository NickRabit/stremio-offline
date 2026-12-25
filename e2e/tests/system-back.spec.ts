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
  // Each level has its own entry, or Safari would show the picture of another page during a swipe.
  const level = () => page.evaluate(() => Number(history.state?.inside ?? 0));
  await expect.poll(level).toBeGreaterThan(1);
  const deepest = await level();

  await page.goBack();
  await expect(dialog).toBeHidden();
  await expect.poll(level).toBe(deepest - 1);
  await expect(list).toBeVisible();
  await page.goBack();
  await expect(page.locator("main.view-home")).toBeVisible();
  await expect(page.locator(".detail-panel")).toBeHidden();
  await expect.poll(level).toBe(0);

  // Forward shows again what Back closed, but never a window.
  await page.goForward();
  await expect(page.locator("main.view-catalog")).toBeVisible();
  await expect.poll(level).toBe(1);
  await page.goBack();
  await expect(page.locator("main.view-home")).toBeVisible();
});

test("the browser's Forward returns through a detail and the folders of the library", async ({ page }) => {
  await page.goto("/");
  await page.locator("aside.sidebar nav").getByRole("button", { name: "Domů", exact: true }).click();
  await page.locator("aside.sidebar nav").getByRole("button", { name: "Knihovna", exact: true }).click();
  await page.locator(".library-open").first().click();
  const level = () => page.evaluate(() => Number(history.state?.inside ?? 0));
  const back = page.locator(".library-back:visible").first();
  await expect(back).toBeVisible();
  await expect.poll(level).toBeGreaterThan(1);
  const deepest = await level();
  const opened = await page.locator("main.view-library nav.crumbs").innerText();
  for (let step = deepest; step > 0; step--) { await page.goBack(); await expect.poll(level).toBe(step - 1); }
  await expect(page.locator("main.view-home")).toBeVisible();
  for (let step = 1; step <= deepest; step++) { await page.goForward(); await expect.poll(level).toBe(step); }
  await expect(back).toBeVisible();
  await expect(page.locator("main.view-library nav.crumbs")).toHaveText(opened, { useInnerText: true });
});

// Closing the menu steps back in the history a moment later, and the browser used to drop the reload for it:
// the account was signed out and its page stayed.
test("signing out loads the page again over a slow server", async ({ page }) => {
  await page.goto("/");
  const account = page.locator(".account-trigger");
  await expect(account).toBeVisible();
  // The session itself stays, the other journeys go on with it.
  await page.route("**/api/auth/logout", (route) => route.fulfill({ json: { remaining: 1 } }));
  await page.route((url) => url.pathname === "/", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.continue();
  });
  await account.click();
  await expect.poll(() => page.evaluate(() => Number(history.state?.inside ?? 0))).toBeGreaterThan(0);
  await page.evaluate(() => { (window as { before?: boolean }).before = true; });
  await page.locator(".account-menu [role='menuitem']").last().click();
  await expect.poll(() => page.evaluate(() => (window as { before?: boolean }).before ?? false).catch(() => true), { timeout: 5_000 }).toBe(false);
  await expect(account).toBeVisible();
});

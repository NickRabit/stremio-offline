import { expect, test, type Page } from "@playwright/test";
import { addonManifest, appUrl } from "../../playwright.config";

/** What the server answered, which the asking page itself may not see. */
const change = async (page: Page) => {
  const answered = page.waitForResponse((response) => response.url().endsWith("/api/library/scan/stop"));
  await page.evaluate((url) => fetch(url, { method: "POST", mode: "no-cors", credentials: "include" }).catch(() => undefined), `${appUrl}/api/library/scan/stop`);
  return (await answered).status();
};

test("a page on another port of the same host cannot change anything for the signed-in person", async ({ page }) => {
  await page.goto(addonManifest);
  expect(await change(page)).toBe(403);
  await page.goto("/");
  expect(await change(page)).toBe(204);
});

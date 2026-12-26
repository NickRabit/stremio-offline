import { expect, type Locator, type Page } from "@playwright/test";

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A More menu entry by its label. A badge (the Following indicator) is part
 *  of the accessible name, so the match allows a trailing number. */
export const menuItem = (page: Page, name: string): Locator =>
  page.getByRole("menuitem", { name: new RegExp(`^${escape(name)}(\\s+\\d+)?$`) });

/** Opens a destination the way a person does at any width: a visible button when the
 *  navigation shows it, otherwise through the More menu the compact navigation folds it into. */
export async function goToView(page: Page, name: string, more = "Více") {
  await expect(page.locator("aside.sidebar nav")).toBeVisible();
  const button = page.locator("aside.sidebar nav").getByRole("button", { name, exact: true });
  if (await button.isVisible()) { await button.click(); return; }
  await page.locator("aside.sidebar nav").getByRole("button", { name: more, exact: true }).click();
  await menuItem(page, name).click();
}

/** Opens a Settings section by its exact name; on a phone returns to the index first. */
export async function openSettingsSection(page: Page, name: string): Promise<void> {
  const back = page.locator(".settings-back");
  if (await back.isVisible()) await back.click();
  const section = page.getByRole("tab", { name, exact: true });
  const id = await section.getAttribute("id");
  await section.click();
  // On a phone the index hides once the section opens, so the tab is checked by its id.
  await expect(page.locator(`[id="${id}"]`)).toHaveAttribute("aria-selected", "true");
}

/** Settings, then a section by its exact name (see openSettingsSection). */
export async function openSettings(page: Page, section: string, settings = "Nastavení"): Promise<void> {
  await goToView(page, settings);
  await openSettingsSection(page, section);
}

/** Waits until the page has stopped stepping through its history. Closing a menu or a dialog steps
 *  back a moment later, and the browser cancels a page load caught by that step. */
async function settle(page: Page): Promise<void> {
  const entry = () => page.evaluate(() => JSON.stringify(history.state));
  let last = await entry();
  for (let steady = 0; steady < 5;) {
    await new Promise((resolve) => setTimeout(resolve, 60));
    const now = await entry();
    steady = now === last ? steady + 1 : 0;
    last = now;
  }
}

export async function reload(page: Page): Promise<void> {
  await settle(page);
  await page.reload();
}

/** Loads the application again over a page that already shows it; a plain `goto` is for a new page. */
export async function reopen(page: Page, url = "/"): Promise<void> {
  await settle(page);
  await page.goto(url);
}

/** Leaves the application before a test signs its session out or over to another account: a page
 *  still open would notice on its own, and step through its history while the next one loads. */
export async function leave(page: Page): Promise<void> {
  await reopen(page, "about:blank");
}

import { expect, test, type Page } from "@playwright/test";

const admin = { username: "e2e-admin", password: "e2e-password" };
const alpha = { username: "psw-alpha", password: "alpha-password" };
const beta = { username: "psw-beta", password: "beta-password" };
const pin = "2468";

const login = async (page: Page, account: { username: string; password: string }) => {
  const response = await page.request.post("/api/auth/login", {
    data: { username: account.username, password: account.password, remember: true },
  });
  expect(response.ok()).toBe(true);
};

const createAccount = async (page: Page, account: { username: string; password: string }) => {
  const response = await page.request.post("/api/users", {
    data: { username: account.username, password: account.password, role: "user" },
  });
  expect(response.status()).toBe(201);
  return await response.json() as { id: string };
};

const accountRow = (page: Page, username: string) =>
  page.locator(".account-menu [role='menuitem']").filter({ hasText: username });

const openMenu = async (page: Page) => {
  await page.locator(".account-trigger").click();
  await expect(page.locator(".account-menu")).toBeVisible();
};

const openFavorites = async (page: Page, mobile: boolean) => {
  if (mobile) {
    await page.locator(".nav-more").click();
    await page.getByRole("menuitem", { name: "Oblíbené", exact: true }).click();
  } else {
    await page.getByRole("button", { name: "Oblíbené", exact: true }).click();
  }
};

const waitForReload = async (page: Page, action: () => Promise<void>) => {
  const reloaded = page.waitForNavigation();
  await action();
  await reloaded;
};

const journey = async (page: Page, mobile: boolean) => {
  const second = await page.context().newPage();
  try {
    await login(page, admin);
    const alphaAccount = await createAccount(page, alpha);
    const betaAccount = await createAccount(page, beta);

    expect((await page.request.patch(`/api/users/${alphaAccount.id}/pin`, { data: { pin } })).ok()).toBe(true);
    expect((await page.request.patch(`/api/users/${alphaAccount.id}`, { data: { unlock: "pin" } })).ok()).toBe(true);
    expect((await page.request.patch(`/api/users/${betaAccount.id}`, { data: { unlock: "none" } })).ok()).toBe(true);

    await login(page, alpha);
    expect((await page.request.post("/api/watchlist", {
      data: { type: "series", id: "tt-e2e-series", favorite: true },
    })).ok()).toBe(true);
    await login(page, beta);
    expect((await page.request.post("/api/watchlist", {
      data: { type: "movie", id: "tt-e2e-movie", favorite: true },
    })).ok()).toBe(true);

    await Promise.all([page.goto("/"), second.goto("/")]);
    await expect(page.locator(".account-trigger")).toHaveAttribute("title", beta.username);
    await expect(second.locator(".account-trigger")).toHaveAttribute("title", beta.username);

    await openMenu(page);
    await accountRow(page, alpha.username).click();
    const switcher = page.locator(".profile-switcher");
    await expect(switcher.locator(".profile-row").filter({ hasText: alpha.username })).toBeVisible();
    await switcher.locator(".profile-pin").fill(pin);
    await waitForReload(page, () => switcher.locator("button[type='submit']").click());

    await expect(page.locator(".account-trigger")).toHaveAttribute("title", alpha.username);
    await expect(second.locator(".account-trigger")).toHaveAttribute("title", alpha.username);

    await openFavorites(page, mobile);
    await expect(page.locator(".favorites-view")).toBeVisible();
    await expect(page.locator(".favorites-view")).toContainText("tt-e2e-series");
    await expect(page.locator(".favorites-view")).not.toContainText("tt-e2e-movie");
    const favorites = await page.request.get("/api/favorites")
      .then((response) => response.json() as Promise<{ total: number }>);
    expect(favorites.total, "the previous account's favourite did not follow the switch").toBe(1);

    await openMenu(page);
    await page.locator(".account-menu [role='menuitem']").filter({ hasText: "Změnit obrázek" }).click();
    const picker = page.getByRole("dialog", { name: "Vyberte obrázek" });
    await picker.getByRole("button", { name: "fox", exact: true }).click();
    await expect(picker.getByRole("button", { name: "fox", exact: true })).toHaveAttribute("aria-pressed", "true");
    await picker.getByRole("button", { name: "Zavřít" }).first().click();
    await expect(page.locator('.account-trigger img[src="/avatars/fox.svg"]')).toBeVisible();

    await openMenu(page);
    const signOut = page.locator(".account-menu [role='menuitem']").last();
    await waitForReload(page, () => signOut.click());

    const chooser = page.locator(".profile-switcher-full");
    await expect(chooser).toBeVisible();
    await expect(chooser.locator(".profile-row").filter({ hasText: alpha.username })).toHaveCount(0);
    const betaRow = chooser.locator("button.profile-row").filter({ hasText: beta.username });
    await expect(betaRow).toBeVisible();
    await waitForReload(page, () => betaRow.click());

    await expect(page.locator(".account-trigger")).toHaveAttribute("title", beta.username);
    await expect(second.locator(".account-trigger")).toHaveAttribute("title", beta.username);
  } finally {
    await login(page, admin).catch(() => undefined);
    const users = await page.request.get("/api/users")
      .then((response) => response.json() as Promise<Array<{ id: string; username: string }>>)
      .catch(() => []);
    for (const account of users.filter((entry) => entry.username === alpha.username || entry.username === beta.username)) {
      await page.request.delete(`/api/users/${account.id}`).catch(() => undefined);
    }
    await second.close();
  }
};

test("remembered accounts switch, sign out to the chooser and keep another tab in step", async ({ page }) => {
  await journey(page, false);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("the phone can switch, sign out to the chooser and enter another remembered account", async ({ page }) => {
    await journey(page, true);
  });
});

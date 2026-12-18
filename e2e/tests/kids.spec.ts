import { expect, test, type Page } from "@playwright/test";

// One device holds one live session: signing in here as somebody else would revoke the shared
// administrator session every later spec runs on, so these journeys start as a new device.
test.use({ storageState: { cookies: [], origins: [] } });

const admin = { username: "e2e-admin", password: "e2e-password" };
const adult = { username: "kids-adult", password: "adult-password" };
const child = { username: "kids-child", password: "child-password" };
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

const cleanup = async (page: Page) => {
  await login(page, admin).catch(() => undefined);
  const users = await page.request.get("/api/users")
    .then((response) => response.json() as Promise<Array<{ id: string; username: string }>>)
    .catch(() => []);
  for (const account of users.filter((entry) => entry.username === adult.username || entry.username === child.username)) {
    await page.request.delete(`/api/users/${account.id}`).catch(() => undefined);
  }
};

const journey = async (page: Page, mobile: boolean) => {
  try {
    await login(page, admin);
    const adultAccount = await createAccount(page, adult);
    const childAccount = await createAccount(page, child);

    expect((await page.request.patch(`/api/users/${adultAccount.id}/pin`, { data: { pin } })).ok()).toBe(true);
    expect((await page.request.patch(`/api/users/${adultAccount.id}`, { data: { unlock: "pin" } })).ok()).toBe(true);
    expect((await page.request.patch(`/api/users/${childAccount.id}`, { data: { child: true } })).ok()).toBe(true);

    await login(page, adult);
    const refusals: string[] = [];
    page.on("response", (response) => {
      if (response.status() === 403) refusals.push(`${response.request().method()} ${response.url()}`);
    });
    await login(page, child);
    await page.goto("/");
    await expect(page.locator("aside.sidebar.sidebar-child")).toBeVisible();
    const navigation = page.locator("aside.sidebar nav");
    await expect(navigation.getByRole("button")).toHaveCount(2);
    expect(await navigation.getByRole("button").allTextContents()).toEqual(["Domů", "Knihovna"]);
    await expect(page.getByRole("button", { name: "Více", exact: true })).toHaveCount(0);

    await navigation.getByRole("button").nth(1).click();
    await expect(page.locator("main.view-library")).toBeVisible();

    await page.locator(".account-trigger").click();
    const menu = page.locator(".account-menu");
    await expect(menu).toBeVisible();
    await expect(menu.getByText("Přidat účet")).toHaveCount(0);
    const adultItem = menu.locator("[role='menuitem']").filter({ hasText: adult.username });
    await expect(adultItem).toBeVisible();
    await adultItem.click();

    const switcher = page.locator(".profile-switcher");
    await expect(switcher.locator(".profile-remove")).toHaveCount(0);
    await switcher.locator(".profile-pin").fill(pin);
    const reloaded = page.waitForNavigation();
    await switcher.locator("button[type='submit']").click();
    await reloaded;

    await expect(page.locator("aside.sidebar")).toBeVisible();
    await expect(page.locator("aside.sidebar")).not.toHaveClass(/sidebar-child/);
    await expect(page.locator(".account-trigger")).toHaveAttribute("title", adult.username);
    if (mobile) await expect(page.locator(".nav-more")).toBeVisible();
    else await expect(page.locator("aside.sidebar").getByRole("button", { name: "Nastavení", exact: true })).toBeVisible();
    expect(refusals, `child session made refused requests:\n${refusals.join("\n")}`).toEqual([]);
  } finally {
    await cleanup(page);
  }
};

test("a child enters an adult remembered with a PIN and cannot add or remove accounts", async ({ page }) => {
  await journey(page, false);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("the compact child bar still enters the remembered adult with its PIN", async ({ page }) => {
    await journey(page, true);
  });
});

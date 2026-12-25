import { createHmac } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { leave, openSettingsSection } from "./nav";

const admin = { username: "e2e-admin", password: "e2e-password" };
const owner = { username: "e2e-two-factor-apps", password: "two-factor-apps-password" };

const base32 = (text: string) => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const character of text.replace(/\s/g, "").toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(character);
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((value >>> bits) & 255); }
  }
  return Buffer.from(bytes);
};

const totp = (secret: string, step: number) => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", base32(secret)).update(counter).digest();
  const offset = digest[digest.length - 1]! & 15;
  const binary = ((digest[offset]! & 127) << 24) | (digest[offset + 1]! << 16) | (digest[offset + 2]! << 8) | digest[offset + 3]!;
  return String(binary % 1_000_000).padStart(6, "0");
};

const stepNow = () => Math.floor(Date.now() / 30_000);

/** Each app has its own replay guard, so a code only has to beat that app's last step. The server
 *  accepts one step ahead, which keeps the waits short and survives a step boundary mid-submit. */
const nextStep = async (page: Page, used: number) => {
  while (used + 1 > stepNow() + 1) await page.waitForTimeout(500);
  return Math.max(stepNow(), used + 1);
};

const apiLogin = async (page: Page, account: { username: string; password: string }) => {
  const response = await page.request.post("/api/auth/login", { data: { ...account, remember: true } });
  expect(response.ok()).toBe(true);
};

const passwordStep = async (page: Page) => {
  await leave(page);
  await page.context().clearCookies();
  await page.goto("/");
  const form = page.locator("form.login-card");
  await form.locator('input[autocomplete="username"]').fill(owner.username);
  await form.locator('input[autocomplete="current-password"]').fill(owner.password);
  await form.locator("button.primary").click();
  await expect(form.locator('input[autocomplete="one-time-code"]')).toBeVisible();
  return form;
};

const openAccount = async (page: Page) => {
  await page.getByRole("button", { name: "Nastavení", exact: true }).click();
  await openSettingsSection(page, "Účet");
};

const cleanUp = async (page: Page) => {
  await page.context().clearCookies();
  await apiLogin(page, admin).catch(() => undefined);
  const users = await page.request.get("/api/users")
    .then((response) => response.json() as Promise<Array<{ id: string; username: string }>>).catch(() => []);
  for (const account of users.filter((entry) => entry.username === owner.username)) {
    await page.request.delete(`/api/users/${account.id}`).catch(() => undefined);
  }
};

test("an account signs in with either app and rejects a removed app", async ({ page }) => {
  test.setTimeout(180_000);
  try {
    await cleanUp(page);
    const created = await page.request.post("/api/users", { data: { ...owner, role: "user" } });
    expect(created.status()).toBe(201);

    await page.context().clearCookies();
    await apiLogin(page, owner);
    expect((await page.request.patch("/api/auth/password", {
      data: { currentPassword: owner.password, newPassword: owner.password },
    })).ok()).toBe(true);
    expect((await page.request.patch("/api/settings", { data: { uiLanguage: "cs" } })).ok()).toBe(true);

    await page.goto("/");
    await openAccount(page);
    await page.getByRole("button", { name: "Zapnout", exact: true }).click();
    const first = page.getByRole("dialog");
    await first.locator('input[autocomplete="current-password"]').fill(owner.password);
    await first.getByRole("button", { name: "Další" }).click();
    await expect(first.locator("img.two-factor-qr")).toBeVisible();
    const secretA = (await first.locator(".two-factor-key code").innerText()).replace(/\s/g, "");
    await first.locator('input[maxlength="40"]').fill("app A");
    const enabledStep = stepNow();
    await first.locator('input[autocomplete="one-time-code"]').fill(totp(secretA, enabledStep));
    await first.getByRole("button", { name: "Další" }).click();
    await expect(first.locator(".two-factor-codes li")).toHaveCount(10);
    await first.locator('input[type="checkbox"]').check();
    await first.getByRole("button", { name: "Hotovo" }).click();
    await expect(first).toBeHidden();

    await page.getByRole("button", { name: "Přidat další aplikaci", exact: true }).click();
    const add = page.getByRole("dialog");
    await add.locator('input[autocomplete="current-password"]').fill(owner.password);
    const addFactorStep = await nextStep(page, enabledStep);
    await add.locator('input[autocomplete="one-time-code"]').fill(totp(secretA, addFactorStep));
    await add.getByRole("button", { name: "Další" }).click();
    await expect(add.locator("img.two-factor-qr")).toBeVisible();
    const secretB = (await add.locator(".two-factor-key code").innerText()).replace(/\s/g, "");
    await add.locator('input[maxlength="40"]').fill("app B");
    const addedStep = stepNow();
    await add.locator('input[autocomplete="one-time-code"]').fill(totp(secretB, addedStep));
    await add.getByRole("button", { name: "Další" }).click();
    await expect(add).toBeHidden();
    await expect(page.locator(".two-factor-apps")).toContainText("app A");
    await expect(page.locator(".two-factor-apps")).toContainText("app B");

    const bForm = await passwordStep(page);
    const bSignInStep = await nextStep(page, addedStep);
    await bForm.locator('input[autocomplete="one-time-code"]').fill(totp(secretB, bSignInStep));
    await expect(page.locator("aside.sidebar nav")).toBeVisible();

    await openAccount(page);
    const rowA = page.locator(".two-factor-apps li", { hasText: "app A" });
    await rowA.getByRole("button", { name: "Odebrat", exact: true }).click();
    const remove = page.getByRole("dialog");
    await expect(remove).toContainText("app A");
    await remove.locator('input[autocomplete="current-password"]').fill(owner.password);
    const removeStep = await nextStep(page, bSignInStep);
    await remove.locator('input[autocomplete="one-time-code"]').fill(totp(secretB, removeStep));
    await remove.getByRole("button", { name: "Odebrat", exact: true }).click();
    await expect(remove).toBeHidden();
    await expect(page.locator(".two-factor-apps")).not.toContainText("app A");

    const rejectedForm = await passwordStep(page);
    const rejectedStep = await nextStep(page, addFactorStep);
    await rejectedForm.locator('input[autocomplete="one-time-code"]').fill(totp(secretA, rejectedStep));
    await expect(rejectedForm.locator(".login-error")).toBeVisible();
    await expect(rejectedForm.locator('input[autocomplete="one-time-code"]')).toHaveValue("");

    const bFinalStep = await nextStep(page, removeStep);
    await rejectedForm.locator('input[autocomplete="one-time-code"]').fill(totp(secretB, bFinalStep));
    await expect(page.locator("aside.sidebar nav")).toBeVisible();
  } finally {
    await cleanUp(page);
  }
});

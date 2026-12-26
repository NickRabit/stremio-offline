import { createHmac } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { leave, openSettingsSection } from "./nav";

// One account of its own turns two-factor sign-in on through Settings, signs in with a recovery
// code and with a code from the "app", and turns it off again. The shared administrator is never
// touched: turning the factor on rotates the account's sessions, and other specs sign in as it.

const admin = { username: "e2e-admin", password: "e2e-password" };
const owner = { username: "e2e-two-factor", password: "two-factor-password" };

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

/** A code is accepted once, so the next sign-in waits for a step the last one did not use. */
const nextStep = async (page: Page, used: number) => {
  while (stepNow() <= used) await page.waitForTimeout(500);
  return stepNow();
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

test("an account turns two-factor sign-in on, signs in with both kinds of code and turns it off", async ({ page }) => {
  test.setTimeout(120_000);
  try {
    await cleanUp(page);
    const created = await page.request.post("/api/users", { data: { ...owner, role: "user" } });
    expect(created.status()).toBe(201);

    // An administrator-set password has to be replaced first; the account then owns it.
    await page.context().clearCookies();
    await apiLogin(page, owner);
    expect((await page.request.patch("/api/auth/password", { data: { currentPassword: owner.password, newPassword: owner.password } })).ok()).toBe(true);
    expect((await page.request.patch("/api/settings", { data: { uiLanguage: "cs" } })).ok()).toBe(true);

    await page.goto("/");
    await openAccount(page);
    await page.getByRole("button", { name: "Zapnout", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.locator('input[autocomplete="current-password"]').fill(owner.password);
    await dialog.getByRole("button", { name: "Další" }).click();
    await expect(dialog.locator("img.two-factor-qr")).toBeVisible();
    const secret = (await dialog.locator(".two-factor-key code").innerText()).replace(/\s/g, "");
    const enabledStep = stepNow();
    await dialog.locator('input[autocomplete="one-time-code"]').fill(totp(secret, enabledStep));
    await dialog.getByRole("button", { name: "Další" }).click();
    // The codes arrive with the enable answer: wait for them rather than read the step before it.
    await expect(dialog.locator(".two-factor-codes li")).toHaveCount(10);
    const codes = await dialog.locator(".two-factor-codes li").allInnerTexts();
    const done = dialog.getByRole("button", { name: "Hotovo" });
    await expect(done).toBeDisabled();
    await dialog.locator('input[type="checkbox"]').check();
    await done.click();
    await expect(dialog).toBeHidden();

    // A recovery code signs in once.
    const recoveryForm = await passwordStep(page);
    await recoveryForm.getByRole("button", { name: "Použít záchranný kód" }).click();
    await recoveryForm.locator('input[autocomplete="off"]').fill(codes[0]!.toLowerCase());
    await recoveryForm.locator("button.primary").click();
    await expect(page.locator("aside.sidebar nav")).toBeVisible();

    // A code from the app, from a step the enrolment did not use; six digits submit by themselves.
    const codeForm = await passwordStep(page);
    const signInStep = await nextStep(page, enabledStep);
    await codeForm.locator('input[autocomplete="one-time-code"]').fill(totp(secret, signInStep));
    await expect(page.locator("aside.sidebar nav")).toBeVisible();

    // Turning it off asks for the password and a code; a recovery code is enough.
    await openAccount(page);
    await page.getByRole("button", { name: "Vypnout", exact: true }).click();
    const off = page.getByRole("dialog");
    await off.locator('input[autocomplete="current-password"]').fill(owner.password);
    await off.getByRole("button", { name: "Použít záchranný kód" }).click();
    await off.locator('input[autocomplete="off"]').fill(codes[1]!);
    await off.getByRole("button", { name: "Vypnout" }).click();
    await expect(off).toBeHidden();

    await page.context().clearCookies();
    const plain = await page.request.post("/api/auth/login", { data: { ...owner, remember: true } });
    expect(plain.status(), "with the factor off the password alone signs in").toBe(200);
  } finally {
    await cleanUp(page);
  }
});

import { expect, test } from "@playwright/test";
import { openSettingsSection } from "./nav";

/** The fixture server is shared, so it is never really restarted here: the backup, its check and
 *  the refused password are real, the restore itself is answered by the test. The real restart
 *  is walked in server/src/instance-restore-process.test.ts. */
test.describe("server backups", () => {
  test("a backup is made, checked and restored over a restart", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Nastavení", exact: true }).click();
    await openSettingsSection(page, "Záloha");
    const card = page.locator(".server-backup-section");
    await card.getByRole("button", { name: "Zálohovat teď" }).click();
    const rows = card.locator(".server-backup-list li");
    await expect(rows.first()).toBeVisible();
    const { backups } = await (await page.request.get("/api/backups")).json() as { backups: Array<{ name: string; createdAt: string; version: string }> };

    await rows.first().getByRole("button", { name: /^Obnovit/ }).click();
    const dialog = page.getByRole("dialog", { name: "Obnovení zálohy" });
    await expect(dialog).toContainText("Účty, hesla, přístup do knihoven a přihlášená zařízení zůstanou tak, jak jsou dnes.");
    const go = dialog.getByRole("button", { name: "Obnovit a restartovat" });
    await expect(go).toBeDisabled();
    await dialog.getByLabel("Stávající heslo").fill("not-the-password");
    await go.click();
    await expect(dialog.getByRole("alert")).toBeVisible();

    const base = { schedule: "weekly", kept: 4, folder: "/data/backups", running: false, backups };
    let asked = 0;
    await page.route("**/api/backups/*/restore", (route) => route.fulfill({ status: 202, json: { ...base, restore: { name: backups[0]!.name, step: "saving" } } }));
    await page.route("**/api/backups", (route) => {
      asked += 1;
      if (asked === 1) return route.fulfill({ json: { ...base, restore: { name: backups[0]!.name, step: "restarting" } } });
      if (asked === 2) return route.abort("connectionrefused");
      return route.fulfill({ json: { ...base, lastRestore: { backup: backups[0], safetyCopy: "2026-12-26_120000", at: new Date().toISOString(), outcome: "restored" } } });
    });
    await go.click();
    await expect(dialog).toContainText("Ukládají se dnešní data…");
    await expect(dialog).toContainText("Server se restartuje…");
    await expect(dialog).toContainText("Server je zpátky");
    await dialog.getByRole("button", { name: "Pokračovat" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator(".sidebar")).toBeVisible();
  });

  test("a backup is saved as a file and added back from it", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Nastavení", exact: true }).click();
    await openSettingsSection(page, "Záloha");
    const card = page.locator(".server-backup-section");
    await card.getByRole("button", { name: "Zálohovat teď" }).click();
    const rows = card.locator(".server-backup-list li");
    await expect(rows.first()).toBeVisible();
    await expect(card.getByRole("button", { name: "Zálohovat teď" })).toBeEnabled();

    await rows.first().getByRole("button", { name: /^Stáhnout zálohu/ }).click();
    const saving = page.getByRole("dialog", { name: "Stažení zálohy" });
    await saving.getByLabel("Heslo k vašemu účtu").fill("e2e-password");
    await saving.getByLabel("Heslo k souboru").fill("password-of-the-file");
    const started = page.waitForEvent("download");
    await saving.getByRole("button", { name: "Stáhnout" }).click();
    const download = await started;
    expect(download.suggestedFilename()).toMatch(/^stremio-offline-backup-.*\.sobackup$/);
    const file = await download.path();
    await expect(saving).toBeHidden();

    await card.locator('input[type="file"]').setInputFiles(file);
    const adding = page.getByRole("dialog", { name: "Přidání zálohy ze souboru" });
    await adding.getByLabel("Heslo k souboru").fill("not-the-password");
    await adding.getByRole("button", { name: "Přidat" }).click();
    await expect(adding.getByRole("alert")).toContainText("Heslo nesouhlasí");
    await adding.getByLabel("Heslo k souboru").fill("password-of-the-file");
    await adding.getByRole("button", { name: "Přidat" }).click();
    // The very same backup is still in the list, so the way in ends there.
    await expect(adding.getByRole("alert")).toHaveText("Tato záloha už v seznamu je.");
  });

  test("only an administrator reaches the backups", async ({ browser }) => {
    const stranger = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      for (const place of ["/api/backups/2026-12-01_030000/check", "/api/backups/2026-12-01_030000/restore", "/api/backups/2026-12-01_030000/download", "/api/backups/upload"]) {
        expect((await stranger.request.post(place, { data: {} })).status()).toBe(401);
      }
    } finally { await stranger.close(); }
  });
});

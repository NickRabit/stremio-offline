import { expect, test, type BrowserContext } from "@playwright/test";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { openSettingsSection, reload } from "./nav";

// An ordinary account that looks after one library of two: what the administrator picks in the
// account dialog, what the library page then offers, and what the server answers.

const root = path.resolve("e2e/.tmp/rights-root");
const sample = path.resolve("e2e/fixtures/media/sample.mp4");
const manager = { username: "rights-manager", password: "rights-manager-password" };
const exists = (...parts: string[]) => stat(path.join(root, ...parts)).then(() => true, () => false);

let context: BrowserContext | undefined;
let accountId: string | undefined;
let libraries: string[] = [];

// In a hook, not in a `finally`: a test that ran out of time may do nothing more, and what it left
// here would fail every test after it.
test.afterEach(async ({ request }) => {
  await context?.close();
  for (const id of libraries) await request.delete(`/api/libraries/${id}?forget=1`);
  if (accountId) await request.delete(`/api/users/${accountId}`);
  await request.delete(`/api/libraries/grants?path=${encodeURIComponent(root)}`);
  await rm(root, { recursive: true, force: true });
  context = undefined;
  accountId = undefined;
  libraries = [];
});

test("an account looks after the library it was given and only watches the other", async ({ page, request, browser }) => {
  for (const name of ["Svěřená", "Cizí"]) await mkdir(path.join(root, name, "Archiv"), { recursive: true });
  for (const name of ["Rodinný klip.mkv", "Starý klip.mkv"]) await copyFile(sample, path.join(root, "Svěřená", name));
  await copyFile(sample, path.join(root, "Cizí", "Cizí klip.mkv"));
  expect((await request.post("/api/libraries/grants", { data: { path: root } })).status()).toBe(201);
  accountId = (await (await request.post("/api/users", { data: { ...manager, roleId: "viewer" } })).json() as { id: string }).id;
  for (const name of ["Svěřená", "Cizí"]) {
    const { id } = await (await request.post("/api/libraries", { data: { name, type: "mixed", root: path.join(root, name) } })).json() as { id: string };
    libraries.push(id);
    expect((await request.patch(`/api/libraries/${id}`, { data: { visibleTo: [accountId], autoScanMetadata: false } })).ok()).toBe(true);
  }

  await page.goto("/");
  await page.getByRole("button", { name: "Nastavení", exact: true }).click();
  await openSettingsSection(page, "Uživatelé");
  await page.locator(".user-admin-row", { hasText: manager.username }).getByRole("button", { name: "Upravit" }).click();
  const editor = page.getByRole("dialog", { name: "Upravit účet" });
  await expect(editor.getByLabel("Role", { exact: true })).toHaveValue("viewer");
  await editor.getByRole("tab", { name: /^Knihovny/ }).click();
  const given = editor.getByLabel("Role v knihovně Svěřená");
  await given.selectOption({ label: "Správce knihovny" });
  await expect.poll(async () => (await (await request.get("/api/users")).json() as Array<{ id: string; libraryRoles: unknown }>).find((user) => user.id === accountId)!.libraryRoles)
    .toEqual([{ libraryId: libraries[0], roleId: "library-manager" }]);
  await editor.getByRole("button", { name: "Zavřít" }).click();
  await expect(page.locator(".role-row", { hasText: "Správce knihovny" })).toContainText(`${manager.username} (v knihovně Svěřená)`);

  context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  expect((await context.request.post("/api/auth/login", { data: { ...manager, remember: true } })).ok()).toBe(true);
  await context.request.patch("/api/settings", { data: { uiLanguage: "cs" } });
  const theirs = await context.newPage();
  await theirs.goto("/");
  await theirs.getByRole("button", { name: "Knihovna", exact: true }).click();
  const item = (name: string) => theirs.locator(".browse-item").filter({ hasText: name }).first();
  const menu = async (name: string) => { await item(name).locator("button").last().click(); };

  await expect(item("Cizí")).toBeVisible();
  await item("Cizí").getByRole("button", { name: /Otevřít složku/ }).click();
  await menu("Cizí klip");
  await expect(theirs.getByRole("button", { name: /Přidat do oblíbených/ })).toBeVisible();
  // Copying takes the right only where the copy lands, and that is the library they look after.
  await expect(theirs.getByRole("button", { name: "Kopírovat", exact: true })).toBeVisible();
  for (const name of ["Smazat", "Přejmenovat", "Přesunout"]) await expect(theirs.getByRole("button", { name, exact: true })).toHaveCount(0);
  await expect(theirs.getByRole("button", { name: "Vybrat položky" })).toHaveCount(0);
  expect((await context.request.delete(`/api/library/item?path=${encodeURIComponent(`${libraries[1]}/Cizí klip.mkv`)}`)).status()).toBe(403);
  await theirs.keyboard.press("Escape");

  await theirs.getByRole("button", { name: "Knihovna", exact: true }).first().click();
  await item("Svěřená").getByRole("button", { name: /Otevřít složku/ }).click();
  await menu("Rodinný klip");
  await expect(theirs.getByRole("button", { name: "Přiřadit…" })).toBeVisible();
  await theirs.getByRole("button", { name: "Přejmenovat", exact: true }).click();
  const rename = theirs.getByRole("dialog", { name: "Přejmenovat" });
  await rename.getByRole("textbox").fill("Dovolená");
  await rename.getByRole("button", { name: "Uložit" }).click();
  await expect.poll(() => exists("Svěřená", "Dovolená.mkv")).toBe(true);

  await menu("Dovolená");
  await theirs.getByRole("button", { name: "Přesunout", exact: true }).click();
  const move = theirs.getByRole("dialog", { name: "Přesunout" });
  await expect(move.locator(".move-libraries"), "the other library is no destination").toHaveCount(0);
  await move.locator(".move-list button", { hasText: "Archiv" }).click();
  await move.getByRole("button", { name: "Přesunout sem" }).click();
  await expect.poll(() => exists("Svěřená", "Archiv", "Dovolená.mkv")).toBe(true);
  // The page follows the file to its new folder, so the next one is a step back.
  await expect(item("Archiv")).toHaveCount(0);
  await expect(item("Dovolená")).toBeVisible();
  await theirs.getByRole("button", { name: "Svěřená", exact: true }).click();

  await menu("Starý klip");
  await theirs.getByRole("button", { name: "Smazat", exact: true }).click();
  const question = theirs.locator(".confirm-overlay");
  await expect(question).toContainText("Všem, kdo tuhle knihovnu používají");
  await question.getByRole("button", { name: "Smazat" }).click();
  await expect.poll(() => exists("Svěřená", "Starý klip.mkv")).toBe(false);

  // With one library left to see of the server's several, its list is still a list of libraries.
  expect((await request.patch(`/api/libraries/${libraries[1]}`, { data: { visibleTo: [] } })).ok()).toBe(true);
  await reload(theirs);
  await theirs.getByRole("button", { name: "Knihovna", exact: true }).first().click();
  await expect(item("Svěřená")).toBeVisible();
  await expect(theirs.getByRole("button", { name: "Vybrat položky" })).toHaveCount(0);
  await expect(theirs.locator(".browse-tools").getByRole("button", { name: "Přehrát náhodně" })).toHaveCount(0);
  await item("Svěřená").getByRole("button", { name: /Otevřít složku/ }).click();
  await expect(theirs.getByRole("button", { name: "Přehrát náhodně" }).first()).toBeVisible();

  // Taken back, the actions go away and the server refuses them.
  expect((await request.put(`/api/libraries/${libraries[0]}/roles/${accountId}`, { data: { roleId: null } })).ok()).toBe(true);
  await reload(theirs);
  await theirs.getByRole("button", { name: "Knihovna", exact: true }).first().click();
  await item("Svěřená").getByRole("button", { name: /Otevřít složku/ }).click();
  await expect(item("Archiv")).toBeVisible();
  await expect(theirs.getByRole("button", { name: "Vybrat položky" })).toHaveCount(0);
  expect((await context.request.delete(`/api/library/item?path=${encodeURIComponent(`${libraries[0]}/Archiv`)}`)).status()).toBe(403);
  expect(await exists("Svěřená", "Archiv", "Dovolená.mkv")).toBe(true);
});

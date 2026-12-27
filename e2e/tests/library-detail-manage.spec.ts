import { expect, test, type Page } from "@playwright/test";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { checkDetailActions } from "./detail-layout";
import { fixtureLibraryTitles } from "./fixture-library";
import { goToView } from "./nav";

const sample = path.resolve("e2e/fixtures/media/sample.mp4");
const downloads = path.resolve("e2e/.tmp/downloads");
const film = fixtureLibraryTitles.find((title) => title.type === "movie")!;
const series = fixtureLibraryTitles.find((title) => title.type === "series")!;
const clip = "Neznámý záznam z detailu.mkv";
const show = "Pořad na smazání";
const files = [1, 2, 3].map((episode) => `Pořad S01E0${episode}.mkv`);

test.beforeEach(async ({ request }) => {
  await mkdir(path.join(downloads, film.folder), { recursive: true });
  await copyFile(sample, path.join(downloads, film.folder, film.files[0]!));
  await copyFile(sample, path.join(downloads, clip));
  await mkdir(path.join(downloads, show), { recursive: true });
  for (const file of files) await copyFile(sample, path.join(downloads, show, file));
  await expect.poll(async () => {
    const { items } = await (await request.get("/api/library/browse", { params: { limit: 120 } })).json() as { items: Array<{ path: string; fileCount?: number }> };
    return items.some((item) => item.path === clip) && items.some((item) => item.path === show && item.fileCount === files.length);
  }, { timeout: 30_000 }).toBe(true);
  expect((await request.post("/api/library/match", { data: { path: clip, id: "", type: "movie" } })).ok()).toBe(true);
  expect((await request.post("/api/library/match", { data: { path: show, id: series.id, type: "series" } })).ok()).toBe(true);
});

test.afterEach(async () => {
  await rm(path.join(downloads, clip), { force: true });
  await rm(path.join(downloads, show), { recursive: true, force: true });
});

const exists = (file: string) => stat(path.join(downloads, file)).then(() => true, () => false);
const detailOf = (page: Page) => page.locator(".library-local-detail");
const open = async (page: Page, item: string) => {
  await page.goto("/");
  await goToView(page, "Knihovna");
  await page.locator(`[data-path="${item}"] .library-open`).click();
  await expect(detailOf(page).locator("dl.detail-tech")).toBeVisible();
};
const action = (page: Page, name: string) => detailOf(page).locator(".detail-secondary").getByRole("button", { name, exact: true });

test("an unknown film is identified in its detail, then deleted from it for good", async ({ page }) => {
  await open(page, clip);
  await checkDetailActions(page, detailOf(page));
  await action(page, "Přiřadit k titulu").click();
  const dialog = page.getByRole("dialog");
  const name = dialog.getByRole("textbox", { name: "Název" });
  // The dialog fills in what it read from the file name first.
  await expect(name).toHaveValue(path.parse(clip).name);
  await name.fill("Zkušební film");
  await dialog.getByRole("button", { name: "Hledat", exact: true }).click();
  await dialog.locator(".identify-results").getByRole("button", { name: /Zkušební film/ }).first().click();
  await dialog.getByRole("button", { name: "Použít tento titul" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(detailOf(page).locator(".library-detail-hero h2")).toHaveText("Zkušební film");
  await expect(action(page, "Přiřadit k jinému titulu")).toBeFocused();

  await action(page, "Smazat z knihovny").click();
  // The film has another copy in the library, so the dialog may ask which one.
  const choice = dialog.getByRole("combobox");
  if (await choice.count()) await choice.selectOption(clip);
  await expect(dialog).toContainText(`Smazat soubor „${clip}“?`);
  await dialog.getByRole("button", { name: "Smazat", exact: true }).click();
  await expect(page.getByText("Smazáno.")).toBeVisible();
  await expect(detailOf(page)).toHaveCount(0);
  await expect(page.locator(`[data-path="${film.folder}"]`)).toBeVisible();
  await expect(page.locator(`[data-path="${clip}"]`)).toHaveCount(0);
  expect(await exists(clip)).toBe(false);

  // Forward has nowhere to go: the title it would lead to is gone.
  await page.waitForTimeout(500);
  await page.goForward({ waitUntil: "commit" }).catch(() => undefined);
  await page.waitForTimeout(500);
  await expect(detailOf(page)).toHaveCount(0);
  await expect(page.locator(`[data-path="${film.folder}"]`)).toBeVisible();
});

test("one episode is deleted and the show stays, then the show goes as a whole", async ({ page }) => {
  await open(page, show);
  const detail = detailOf(page);
  await detail.locator(".episode-list button", { hasText: "01×02" }).click();
  await expect(detail.locator(".episode-card h3 b")).toHaveText("01×02");
  await action(page, "Smazat z knihovny").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("combobox").locator("option").first()).toHaveText(`Jen tento soubor · ${files[1]}`);
  await dialog.getByRole("button", { name: "Smazat", exact: true }).click();
  await expect(detail.locator(".episode-row-code")).toHaveText(["01×01", "01×03"]);
  await expect(detail.locator(".episode-card h3 b")).toHaveText("01×03");
  await expect(detail.locator("dl.detail-tech")).toContainText(files[2]!);
  expect(await exists(path.join(show, files[1]!))).toBe(false);
  expect(await exists(path.join(show, files[0]!))).toBe(true);

  await action(page, "Smazat z knihovny").click();
  await dialog.getByRole("combobox").selectOption(show);
  await expect(dialog).toContainText(`Smazat složku „${show}“ i se vším uvnitř?`);
  await expect(dialog).toContainText("Zmizí s tím 2 díly.");
  await dialog.getByRole("button", { name: "Smazat", exact: true }).click();
  await expect(detail).toHaveCount(0);
  await expect(page.locator(`[data-path="${film.folder}"]`)).toBeVisible();
  await expect(page.locator(`[data-path="${show}"]`)).toHaveCount(0);
  expect(await exists(show)).toBe(false);

  await page.waitForTimeout(500);
  await page.goForward({ waitUntil: "commit" }).catch(() => undefined);
  await page.waitForTimeout(500);
  await expect(detail).toHaveCount(0);
  await page.goBack({ waitUntil: "commit" }).catch(() => undefined);
  await expect(detail).toHaveCount(0);
});

test("Back closes the delete question first and only then the title", async ({ page }) => {
  await open(page, show);
  await action(page, "Smazat z knihovny").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.waitForTimeout(300);
  await page.goBack({ waitUntil: "commit" }).catch(() => undefined);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(detailOf(page)).toBeVisible();
  await page.goBack({ waitUntil: "commit" }).catch(() => undefined);
  await expect(detailOf(page)).toHaveCount(0);
  await expect(page.locator(`[data-path="${show}"]`)).toBeVisible();
  expect(await exists(path.join(show, files[0]!))).toBe(true);
});

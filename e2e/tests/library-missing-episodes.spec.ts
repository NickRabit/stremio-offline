import { expect, test } from "@playwright/test";
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { goToView } from "./nav";

const sample = path.resolve("e2e/fixtures/media/sample.mp4");
const show = "Pořad s mezerami (2020)";
const directory = path.resolve("e2e/.tmp/downloads", show);

const clean = async () => { await rm(directory, { recursive: true, force: true }); };

test.beforeEach(async ({ request }) => {
  await clean();
  await mkdir(path.join(directory, "Season 1"), { recursive: true });
  await copyFile(sample, path.join(directory, "Season 1", "Pořad S01E01.mkv"));
  await expect.poll(async () => {
    const { items } = await (await request.get("/api/library/browse", { params: { limit: 120 } })).json() as { items: Array<{ path: string }> };
    return items.some((item) => item.path === show);
  }, { timeout: 30_000 }).toBe(true);
  expect((await request.post("/api/library/match", { data: { path: show, id: "tt-e2e-gaps", type: "series" } })).ok()).toBe(true);
});

test.afterEach(async ({ request }) => {
  const { jobs = [] } = await (await request.get("/api/downloads")).json() as { jobs?: Array<{ id: string; title: string }> };
  for (const job of jobs.filter((entry) => entry.title.startsWith(show))) await request.delete(`/api/downloads/${job.id}`);
  await clean();
});

test("the missing episodes of a show are downloaded into its own folder and join its detail", async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await goToView(page, "Knihovna");
  await page.evaluate(() => window.localStorage.setItem("stremio-offline-save-target-series", "untouched"));
  await page.locator(`[data-path="${show}"] .library-open`).click();
  const detail = page.locator(".library-local-detail");
  await expect(detail.locator(".episode-row-code")).toHaveText(["01×01"]);

  await detail.getByRole("button", { name: "Celý seriál", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator(".series-bulk-count")).toHaveText("2 díly připraveny · 1 už v knihovně");
  await dialog.getByRole("radio", { name: /^Menší soubory/ }).check();
  await dialog.getByRole("button", { name: "Zařadit 2 díly" }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => window.localStorage.getItem("stremio-offline-save-target-series"))).toBe("untouched");

  const files = async () => (await readdir(directory, { recursive: true })).filter((file) => /S\d\dE\d\d[^/]*\.(mkv|mp4)$/.test(file))
    .map((file) => /S\d\dE\d\d/.exec(file)![0]).sort();
  await expect.poll(files, { timeout: 60_000 }).toEqual(["S01E01", "S01E02", "S02E01"]);
  expect(await readdir(directory)).not.toContain(show);

  await page.reload();
  await goToView(page, "Knihovna");
  await page.locator(`[data-path="${show}"] .library-open`).click();
  await detail.getByRole("button", { name: "Celý seriál", exact: true }).click();
  await expect(dialog.locator(".series-bulk-count")).toHaveText("Není co stáhnout.");
  await dialog.getByRole("button", { name: "Zrušit" }).click();
  await expect(detail.locator(".episode-row-code")).toHaveText(["01×01", "01×02"]);
});

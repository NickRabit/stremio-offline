import { expect, test, type Page } from "@playwright/test";
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fixtureLibraryTitles } from "./fixture-library";
import { goToView, reload } from "./nav";

// A show nothing in the catalogue knows: its marks live under the folder's own series id.
const unbound = { folder: "Domácí natáčení", files: ["Domácí natáčení S01E01.mkv", "Domácí natáčení S01E02.mkv"] };
const bound = fixtureLibraryTitles.find((title) => title.type === "series")!;
const sample = path.resolve("e2e/fixtures/media/sample.mp4");

test.beforeAll(async () => {
  for (const show of [unbound, bound]) {
    const directory = path.resolve("e2e/.tmp/downloads", show.folder);
    await mkdir(directory, { recursive: true });
    for (const file of show.files) await copyFile(sample, path.join(directory, file));
  }
});

test.beforeEach(async ({ request }) => {
  await expect.poll(async () => {
    const listing = await (await request.get("/api/library/browse")).json() as { items: Array<{ path: string }> };
    return [unbound.folder, bound.folder].every((folder) => listing.items.some((item) => item.path === folder));
  }, { timeout: 30_000 }).toBe(true);
  const matched = await request.post("/api/library/match", { data: { path: bound.folder, id: bound.id, type: bound.type } });
  expect(matched.ok(), await matched.text()).toBe(true);
});

const openShow = async (page: Page, folder: string) => {
  await page.goto("/");
  await goToView(page, "Knihovna");
  await page.locator(`[data-path="${folder}"]`).locator(".library-open").click();
  const detail = page.locator(".library-local-detail");
  await expect(detail.locator(".catalogue-episodes .episode-list")).toBeVisible();
  return detail;
};

const markSeason = async (page: Page, detail: ReturnType<Page["locator"]>, watched: boolean) => {
  await detail.getByRole("button", { name: "Označení zhlédnutí", exact: true }).click();
  await page.getByRole("menu", { name: "Označení zhlédnutí" })
    .getByRole("menuitem", { name: watched ? "Označit 1. sérii jako zhlédnutou" : "Označit 1. sérii jako nezhlédnutou", exact: true }).click();
};

test("a bound library series keeps its watched marks through a reload", async ({ page }) => {
  let detail = await openShow(page, bound.folder);
  const marks = () => detail.locator(".catalogue-episodes .episode-list .episode-watched");
  await expect(marks()).toHaveCount(0);

  await markSeason(page, detail, true);
  await expect(marks()).toHaveCount(2);
  // The hero's own button now says the episode on screen is seen.
  await expect(detail.getByRole("button", { name: "Označit jako nezhlédnuté" })).toBeVisible();

  await reload(page);
  detail = await openShow(page, bound.folder);
  await expect(marks()).toHaveCount(2);

  await markSeason(page, detail, false);
  await expect(marks()).toHaveCount(0);
});

test("an unbound library episode is marked under its folder's series and stays marked", async ({ page }) => {
  const openEpisode = async () => {
    await page.goto("/");
    await goToView(page, "Knihovna");
    await page.locator(`[data-path="${unbound.folder}"]`).locator(".library-open").click();
    await page.locator(`[data-path="${unbound.folder}/${unbound.files[0]}"]`).locator(".library-open").click();
    const detail = page.locator(".library-local-detail");
    await expect(detail).toBeVisible();
    return detail;
  };
  let detail = await openEpisode();
  await detail.getByRole("button", { name: "Označit jako zhlédnuté" }).click();
  await expect(detail.getByRole("button", { name: "Označit jako nezhlédnuté" })).toBeVisible();

  await reload(page);
  detail = await openEpisode();
  await expect(detail.getByRole("button", { name: "Označit jako nezhlédnuté" })).toBeVisible();
  await detail.getByRole("button", { name: "Označit jako nezhlédnuté" }).click();
  await expect(detail.getByRole("button", { name: "Označit jako zhlédnuté" })).toBeVisible();
});

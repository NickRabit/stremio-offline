import { expect, test } from "@playwright/test";
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fixtureLibraryTitles } from "./fixture-library";
import { goToView } from "./nav";

const series = fixtureLibraryTitles.find((title) => title.type === "series")!;
const sample = path.resolve("e2e/fixtures/media/sample.mp4");
const directory = path.resolve("e2e/.tmp/downloads", series.folder);

test.beforeAll(async () => {
  await mkdir(directory, { recursive: true });
  for (const file of series.files) await copyFile(sample, path.join(directory, file));
});

test.beforeEach(async ({ request }) => {
  await expect.poll(async () => {
    const listing = await (await request.get("/api/library/browse")).json() as { items: Array<{ path: string }> };
    return listing.items.some((item) => item.path === series.folder);
  }, { timeout: 30_000 }).toBe(true);
  const matched = await request.post("/api/library/match", {
    data: { path: series.folder, id: series.id, type: series.type },
  });
  expect(matched.ok(), await matched.text()).toBe(true);
});

test("every file of a matched series names the title it belongs to", async ({ request }) => {
  const listing = await (await request.get("/api/library/browse", { params: { path: series.folder } })).json() as { items: Array<{ titleId?: string }> };
  expect(listing.items.map((item) => item.titleId)).toEqual(series.files.map(() => series.id));
});

test("a matched local series opens like its catalogue detail and Back leaves the show", async ({ page }) => {
  await page.goto("/");
  await goToView(page, "Knihovna");

  const tile = page.locator(`[data-path="${series.folder}"]`);
  await expect(tile).toBeVisible();
  await tile.locator(".library-open").click();

  const detail = page.locator(".library-local-detail");
  await expect(detail).toBeVisible();
  await expect(detail.locator(".library-detail-hero h2")).toHaveText(series.folder);
  const episodeBlock = detail.locator(".catalogue-episodes");
  // The list is always open, and the chosen episode has its card under the hero.
  await expect(episodeBlock.locator(".episode-list")).toBeVisible();
  await expect(detail.locator(".episode-card")).toBeVisible();
  await expect(detail.locator(".library-detail-play .split-button")).toBeVisible();
  await expect(detail.locator("dl.detail-tech")).toBeVisible();

  const codeFor = (file: string) => {
    const match = /S(\d{2})E(\d{2})/.exec(file)!;
    return `${match[1]}×${match[2]}`;
  };
  const fileFor = (code: string) => series.files.find((file) => codeFor(file) === code)!;
  const fileRow = () => detail.locator(".detail-tech dt").filter({ hasText: "Soubor" })
    .locator("xpath=following-sibling::dd[1]");

  const firstCode = (await detail.locator(".episode-card h3 b").textContent())!.trim();
  const otherCode = series.files.map(codeFor).find((code) => code !== firstCode)!;
  await expect(fileRow()).toHaveText(fileFor(firstCode));

  await episodeBlock.locator(".episode-list button", { hasText: otherCode }).click();
  await expect(detail.locator(".episode-card")).toContainText(otherCode);
  await expect(episodeBlock.locator(".episode-list button.selected")).toContainText(otherCode);
  await expect(fileRow()).toHaveText(fileFor(otherCode));
  await expect(detail.locator(".library-detail-play .split-button")).toBeVisible();

  await page.locator(".library-back").click();
  await expect(detail).toHaveCount(0);
  await expect(tile).toBeVisible();
});

test("the series detail keeps the chosen episode through its real folder listing", async ({ page }) => {
  await page.goto("/");
  await goToView(page, "Knihovna");
  await page.locator(`[data-path="${series.folder}"] .library-open`).click();

  const detail = page.locator(".library-local-detail");
  await expect(detail).toBeVisible();
  const episodeBlock = detail.locator(".catalogue-episodes");
  await episodeBlock.locator(".episode-list button", { hasText: "01×02" }).click();
  await expect(detail.locator(".episode-card")).toContainText("01×02");

  await detail.locator('.detail-secondary button[title="Otevřít složku"]').click();
  await expect(detail).toHaveCount(0);
  const first = page.locator(`[data-path="${series.folder}/${series.files[0]}"]`);
  const second = page.locator(`[data-path="${series.folder}/${series.files[1]}"]`);
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();
  await expect(page.getByRole("button", { name: "Vybrat položky", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Detail titulu", exact: true })).toBeVisible();

  await first.locator(".browse-menu").click();
  await expect(first.getByRole("button", { name: "Přejmenovat", exact: true })).toBeVisible();
  await expect(first.getByRole("button", { name: "Přesunout", exact: true })).toBeVisible();
  await expect(first.getByRole("button", { name: "Smazat", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Detail titulu", exact: true }).click();
  await expect(detail).toBeVisible();
  await expect(detail.locator(".episode-card")).toContainText("01×02");
});

test("leaving the series folder ends its folder view", async ({ page }) => {
  await page.goto("/");
  await goToView(page, "Knihovna");
  const tile = page.locator(`[data-path="${series.folder}"]`);
  await tile.locator(".library-open").click();
  await page.locator('.library-local-detail .detail-secondary button[title="Otevřít složku"]').click();
  await expect(page.getByRole("button", { name: "Detail titulu", exact: true })).toBeVisible();

  await page.locator(".crumbs").getByRole("button", { name: "Knihovna", exact: true }).click();
  await tile.locator(".library-open").click();

  await expect(page.locator(".library-local-detail")).toBeVisible();
  await expect(page.getByRole("button", { name: "Detail titulu", exact: true })).toHaveCount(0);
});

test("a Home episode card opens the local series on that episode", async ({ page, request }) => {
  const file = series.files.find((name) => name.includes("S01E02"))!;
  const relative = `${series.folder}/${file}`;
  const key = `file:${relative}`;
  await request.post("/api/progress", {
    data: { key, path: relative, title: series.folder, position: 120, duration: 2400 },
  });
  try {
    await page.goto("/");
    await goToView(page, "Domů");
    const card = page.locator('.home-row[data-row="resume"] .home-card', { hasText: series.folder });
    await expect(card).toBeVisible();
    await card.locator(".browse-open").click();

    const detail = page.locator(".library-local-detail");
    await expect(detail).toBeVisible();
    await expect(detail.locator(".episode-card")).toContainText("01×02");
    const current = page.locator('.crumbs button[aria-current="page"]');
    await expect(current).toHaveText(series.folder);
  } finally {
    await request.delete(`/api/progress/${encodeURIComponent(key)}`);
  }
});

test("a file detail's Folder action highlights that file in its parent", async ({ page }) => {
  await page.goto("/");
  await goToView(page, "Knihovna");
  await page.locator(`[data-path="${series.folder}"] .library-open`).click();
  await page.locator('.library-local-detail .detail-secondary button[title="Otevřít složku"]').click();

  const file = page.locator(`[data-path="${series.folder}/${series.files[0]}"]`);
  await file.locator(".library-open").click();
  const detail = page.locator(".library-local-detail");
  await expect(detail).toBeVisible();
  await detail.locator('.detail-secondary button[title="Otevřít složku"]').click();

  await expect(file.locator(".browse-focus-mark")).toBeVisible();
});

test("a local series is followed from its own library detail", async ({ page, request }) => {
  type Follow = { id: string; metaId: string; type: string; name: string };
  const follows = async () => ((await (await request.get("/api/follows")).json()) as { follows: Follow[] }).follows;
  try {
    await page.goto("/");
    await goToView(page, "Knihovna");
    await page.locator(`[data-path="${series.folder}"] .library-open`).click();
    const detail = page.locator(".library-local-detail");
    await expect(detail.locator(".episode-card")).toBeVisible();

    await detail.getByRole("button", { name: "Sledovat", exact: true }).click();
    const setup = page.getByRole("dialog", { name: "Sledovat seriál" });
    await setup.getByRole("radio", { name: /Automaticky stahovat nové díly/ }).check();
    // The start may be a chosen episode, so the dialog knows the show's episodes here too.
    await setup.getByRole("radio", { name: "Od vybraného dílu" }).check();
    await expect(setup.getByLabel("Epizody").locator("option")).toHaveText(["S01E01", "S01E02"]);
    await setup.getByRole("radio", { name: /Jen upozorňovat na nové díly/ }).check();
    await setup.getByRole("button", { name: "Sledovat", exact: true }).click();
    await expect(setup).toBeHidden();
    await expect.poll(async () => (await follows()).map(({ type, metaId }) => ({ type, metaId })))
      .toEqual([{ type: "series", metaId: series.id }]);

    // Another episode of the show keeps the chip, and it opens the follow's own settings.
    const chip = detail.getByRole("button", { name: "Sledujete", exact: true });
    await expect(chip).toBeVisible();
    await detail.locator(".episode-list button", { hasText: "01×02" }).click();
    await expect(detail.locator(".episode-card")).toContainText("01×02");
    await chip.click();
    const dialog = page.getByRole("dialog", { name: "Sledování seriálu" });
    await expect(dialog).toBeVisible();
    await dialog.locator("footer.dialog-foot .primary").click();
    await expect(dialog).toHaveCount(0);

    // Unfollowed, it is offered again, and following anew does not bring the settings back.
    await chip.click();
    await dialog.getByRole("button", { name: "Přestat sledovat" }).click();
    await page.locator(".confirm-card .dialog-foot .primary").click();
    await expect(dialog).toHaveCount(0);
    await detail.getByRole("button", { name: "Sledovat", exact: true }).click();
    await setup.getByRole("radio", { name: /Jen upozorňovat na nové díly/ }).check();
    await setup.getByRole("button", { name: "Sledovat", exact: true }).click();
    await expect(chip).toBeVisible();
    await expect(setup).toBeHidden();
    await expect(dialog).toHaveCount(0);
  } finally {
    for (const follow of await follows()) await request.delete(`/api/follows/${follow.id}`);
  }
});

test("a series followed before its metadata came keeps its poster and episodes", async ({ page, request }) => {
  let release = () => undefined as void;
  const held = new Promise<void>((done) => { release = done; });
  await page.route((url) => url.pathname.startsWith("/api/meta/series/"), async (route) => { await held; await route.continue(); });
  try {
    await page.goto("/");
    await goToView(page, "Knihovna");
    await page.locator(`[data-path="${series.folder}"] .library-open`).click();
    await page.locator(".library-local-detail").getByRole("button", { name: "Sledovat", exact: true }).click();
    const setup = page.getByRole("dialog", { name: "Sledovat seriál" });
    await setup.getByRole("radio", { name: /Automaticky stahovat nové díly/ }).check();
    await setup.getByRole("radio", { name: "Od vybraného dílu" }).check();
    release();
    await expect(setup.getByLabel("Epizody").locator("option")).toHaveText(["S01E01", "S01E02"]);
    await setup.getByRole("radio", { name: /Jen upozorňovat na nové díly/ }).check();
    const sent = page.waitForRequest((candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/api/follows");
    await setup.getByRole("button", { name: "Sledovat", exact: true }).click();
    expect((await sent).postDataJSON()).toMatchObject({ id: series.id, poster: expect.stringMatching(/.+/) });
    await expect(setup).toBeHidden();
  } finally {
    release();
    const { follows } = await (await request.get("/api/follows")).json() as { follows: Array<{ id: string }> };
    for (const follow of follows) await request.delete(`/api/follows/${follow.id}`);
  }
});

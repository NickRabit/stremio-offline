import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { scanLibrary } from "./library-tools";
import { openSettingsSection } from "./nav";

// Outside the download directory, so the layout baselines never see it.
const root = path.resolve("e2e/.tmp/nfo-root");
const named = path.join(root, "x7f3 batch");
const plain = path.join(root, "q9k2 batch");
/** A film beside a folder of extras is a file of its own, so its folder is no title. */
const nested = path.join(root, "k7m2 batch");
const NFO = `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
<movie>
  <title>Film poznaný ze souboru</title>
  <actor><name>Somebody</name><imdbid>nm0000001</imdbid></actor>
  <year>2011</year>
  <imdbid>tt9900001</imdbid>
</movie>
`;

test.beforeAll(async () => {
  for (const folder of [named, plain, nested]) {
    await mkdir(folder, { recursive: true });
    await copyFile("e2e/fixtures/media/sample.mp4", path.join(folder, `${path.basename(folder).split(" ")[0]}.mp4`));
  }
  await writeFile(path.join(named, "x7f3.nfo"), NFO);
  await writeFile(path.join(nested, "k7m2.nfo"), "<movie><title>Nobody knows this one</title></movie>");
  await mkdir(path.join(nested, "Extras"));
  await copyFile("e2e/fixtures/media/sample.mp4", path.join(nested, "Extras", "Trailer.mp4"));
});

/** Every file under a folder with a digest of what is in it. */
const inventory = async (folder: string) => {
  const files = (await readdir(folder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name)).sort();
  return Promise.all(files.map(async (file) => `${path.relative(folder, file)} ${createHash("sha256").update(await readFile(file)).digest("hex")}`));
};

test.afterAll(async () => { await rm(root, { recursive: true, force: true }); });

const openLibrary = async (page: Page, name: string) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Knihovna", exact: true }).click();
  await page.locator(".browse-item.library").filter({ hasText: name }).getByRole("button").first().click();
};

const withLibrary = async (request: APIRequestContext, body: Record<string, unknown>, run: (id: string) => Promise<void>) => {
  expect((await request.post("/api/libraries/grants", { data: { path: root } })).status()).toBe(201);
  const created = await request.post("/api/libraries", { data: { type: "movie", root, ...body } });
  expect(created.status()).toBe(201);
  const library = await created.json() as { id: string; readNfo: boolean };
  expect(library.readNfo).toBe(body.readNfo === true);
  try { await run(library.id); }
  finally {
    await request.delete(`/api/libraries/${library.id}?forget=1`);
    await request.delete(`/api/libraries/grants?path=${encodeURIComponent(root)}`);
  }
};

test("a badly named film is identified by its NFO file once the library reads them", async ({ page }) => {
  await withLibrary(page.request, { name: "S popisky" }, async () => {
    const tile = page.locator(".browse-item", { hasText: "x7f3 batch" });
    await openLibrary(page, "S popisky");
    await expect(tile).toBeVisible();
    await scanLibrary(page);
    await expect(tile.locator(".library-desc"), "with the switch off the file is not used").toHaveCount(0);

    await page.getByRole("button", { name: "Nastavení", exact: true }).click();
    await openSettingsSection(page, "Knihovny");
    const level = () => page.evaluate(() => Number(history.state?.inside ?? 0));
    await expect.poll(level).toBe(1);
    await page.locator(".library-manager .library-admin-row", { hasText: "S popisky" }).getByRole("button", { name: "Upravit knihovnu" }).click();
    const editor = page.getByRole("dialog", { name: "Upravit knihovnu" });
    await expect.poll(level).toBe(2);
    const readNfo = editor.getByRole("checkbox", { name: "Číst soubory NFO" });
    await expect(readNfo).not.toBeChecked();
    await editor.locator("label.library-check", { hasText: "Číst soubory NFO" }).click();
    await expect(readNfo).toBeChecked();
    await editor.getByRole("button", { name: "Uložit změny" }).click();
    await expect(editor).toHaveCount(0);
    // The closed dialog gives back its history entry, and that move would cancel the next load.
    await expect.poll(level).toBe(1);

    await openLibrary(page, "S popisky");
    await scanLibrary(page);
    await expect(tile.locator(".library-desc")).toContainText("Film, který zná jen soubor NFO.");
    await expect(tile).toContainText("2011");
  });
});

test("reading an NFO file writes nothing beside it, where other titles get their artwork", async ({ page }) => {
  const before = [await inventory(named), await inventory(nested)];
  await withLibrary(page.request, { name: "S obrázky", readNfo: true, writeArtwork: true }, async (id) => {
    const tile = page.locator(".browse-item", { hasText: "x7f3 batch" });
    await openLibrary(page, "S obrázky");
    await scanLibrary(page);
    await expect(tile.locator(".library-desc")).toContainText("Film, který zná jen soubor NFO.");
    await expect.poll(async () => {
      const { items, pending } = await (await page.request.get(`/api/library/browse?path=${id}`)).json() as { items: Array<{ poster?: string; wide?: string }>; pending: boolean };
      return !pending && items.length === 3 && items.every((item) => item.poster && item.wide);
    }, { message: "every title has both pictures and none is being written", timeout: 30_000 }).toBe(true);
    expect((await readdir(plain)).length, "a title without an NFO file has them beside it").toBeGreaterThan(1);
    expect([await inventory(named), await inventory(nested)]).toEqual(before);
  });
});

test("a match confirmed by hand is written beside the video, follows a rename and survives a reinstall", async ({ page }) => {
  // The file is written half a minute after the last change, so that nobody waits for it.
  test.setTimeout(180_000);
  const folder = path.join(root, "w4z8 batch");
  await mkdir(folder, { recursive: true });
  await copyFile("e2e/fixtures/media/sample.mp4", path.join(folder, "w4z8.mp4"));
  const others = [await inventory(named), await inventory(plain), await inventory(nested)];
  const written = { timeout: 75_000, intervals: [1_000] };
  await withLibrary(page.request, { name: "Se zápisem" }, async (id) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Nastavení", exact: true }).click();
    await openSettingsSection(page, "Knihovny");
    await page.locator(".library-manager .library-admin-row", { hasText: "Se zápisem" }).getByRole("button", { name: "Upravit knihovnu" }).click();
    const editor = page.getByRole("dialog", { name: "Upravit knihovnu" });
    await expect(editor.getByRole("checkbox", { name: "Zapisovat soubory NFO" })).not.toBeChecked();
    await editor.locator("label.library-check", { hasText: "Zapisovat soubory NFO" }).click();
    await editor.getByRole("button", { name: "Uložit změny" }).click();
    await expect(editor).toHaveCount(0);

    expect((await page.request.post("/api/library/match", { data: { path: `${id}/w4z8 batch`, type: "movie", id: "tt9900001", scope: "unit" } })).status()).toBe(200);
    await expect.poll(async () => (await readdir(folder)).sort(), written).toEqual(["w4z8.mp4", "w4z8.nfo"]);
    expect(await readFile(path.join(folder, "w4z8.nfo"), "utf8")).toContain('<uniqueid type="imdb" default="true">tt9900001</uniqueid>');

    expect((await page.request.post("/api/library/rename", { data: { path: `${id}/w4z8 batch/w4z8.mp4`, name: "w4z8 remux" } })).ok()).toBe(true);
    expect(await readdir(folder), "the old name takes our file with it at once").toEqual(["w4z8 remux.mp4"]);
    await expect.poll(async () => (await readdir(folder)).sort(), written).toEqual(["w4z8 remux.mp4", "w4z8 remux.nfo"]);
  });
  expect([await inventory(named), await inventory(plain), await inventory(nested)], "nothing else in the library was touched").toEqual(others);

  await withLibrary(page.request, { name: "Po přeinstalaci", readNfo: true }, async () => {
    await openLibrary(page, "Po přeinstalaci");
    await scanLibrary(page);
    await expect(page.locator(".browse-item", { hasText: "w4z8 batch" }).locator(".library-desc")).toContainText("Film, který zná jen soubor NFO.");
  });
  await rm(folder, { recursive: true, force: true });
});

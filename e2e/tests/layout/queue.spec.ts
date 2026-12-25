import { expect, test, type Page } from "@playwright/test";
import { resetViews } from "../library-tools";
import { reopen } from "../nav";

test.beforeEach(async ({ request }) => { await resetViews(request); });

const baseJob = {
  received: 0,
  total: 1_000_000_000,
  speed: 0,
  createdAt: "2026-09-01T10:00:00Z",
  updatedAt: "2026-09-02T10:01:30Z",
};

const openDownloads = async (page: Page, jobs: Array<Record<string, unknown>>) => {
  await page.route("**/api/downloads", (route) => route.fulfill({ json: { jobs, halt: null } }));
  await page.goto("/");
  await page.getByRole("button", { name: "Stahování", exact: true }).click();
};

test("running downloads lead the queue and status changes keep every job in its section", async ({ page }, testInfo) => {
  const base = { received: 650_000_000, total: 2_000_000_000, speed: 0, createdAt: "2026-09-01T10:00:00Z", updatedAt: "2026-09-02T10:01:30Z" };
  const jobs = [
    ...Array.from({ length: 25 }, (_, index) => ({ ...base, id: `done-${index}`, title: `Completed film ${index}`, target: `films/film-${index}.mp4`, order: index, status: "completed" })),
    { ...base, id: "waiting", title: "Planet Earth · S01E02 · Mountains", target: "", order: 25, status: "waiting", debridProgress: 36 },
    { ...base, id: "paused", title: "Interstellar (2014)", target: "films/Interstellar/Interstellar.mkv", order: 26, status: "paused" },
    { ...base, id: "failed", title: "Arrival (2016)", target: "films/Arrival/Arrival.mkv", order: 27, status: "failed", error: "Source unavailable" },
    { ...base, id: "queued", title: "Planet Earth · S01E03 · Fresh Water", target: "", order: 28, status: "queued" },
    { ...base, id: "active", title: "Planet Earth · S01E01 · From Pole to Pole", target: "series/Planet Earth/01/01 - From Pole to Pole.mkv", order: 29, status: "downloading", speed: 12_500_000 },
  ];
  await page.route("**/api/downloads", (route) => route.fulfill({ json: { jobs, halt: null } }));
  await page.goto("/");
  await page.getByRole("button", { name: "Stahování", exact: true }).click();
  const pending = page.locator("#dl-attention .dl-row, #dl-queued .dl-row, #dl-paused .dl-row");
  await expect(page.locator("#dl-active .dl-row").first()).toContainText("From Pole to Pole");
  await expect(pending).toHaveCount(4);
  await expect(page.locator("#dl-completed .dl-row")).toHaveCount(0);
  await expect(page.locator("#dl-active .dl-live")).toHaveText("12,5 MB/s");
  await page.locator("#dl-queued .dl-menu-btn").first().click();
  await expect(page.getByRole("menuitem", { name: "Na začátek fronty", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  if (page.viewportSize()!.width > 700) {
    await expect.poll(async () => {
      const sidebar = await page.locator(".sidebar").boundingBox();
      const content = await page.locator(".dl-page").boundingBox();
      return content!.x >= sidebar!.x + sidebar!.width;
    }).toBe(true);
  }
  await page.screenshot({ path: `e2e/.tmp/queue-redesign-${testInfo.project.name}.png`, fullPage: true, animations: "disabled" });
  await page.route("**/api/downloads/active/pause", async (route) => {
    jobs[jobs.length - 1].status = "paused";
    jobs[jobs.length - 1].speed = 0;
    await route.fulfill({ status: 204 });
  });
  await page.locator("#dl-active .dl-menu-btn").click();
  await page.getByRole("menuitem", { name: "Pozastavit", exact: true }).click();
  await expect(page.locator("#dl-active .dl-row")).toHaveCount(0);
  await expect(pending).toHaveCount(5);
  await page.locator(".dl-sec-toggle").click();
  await expect(page.locator("#dl-completed .dl-row")).toHaveCount(20);
  await page.locator("#dl-completed").getByRole("button", { name: "Další", exact: true }).click();
  await expect(page.locator("#dl-completed .dl-row")).toHaveCount(5);
  await expect(pending).toHaveCount(5);
});

test("queue pages, sorts and filters without overflowing the viewport", async ({ page }, testInfo) => {
  const jobs = Array.from({ length: 45 }, (_, index) => ({
    id: `queue-${index}`, title: `Queue ${String(index).padStart(2, "0")} long title for responsive layouts ${"UnbrokenTitle".repeat(20)}`,
    target: `films/a-long-folder/${"unbroken-path".repeat(20)}/queue-${index}.mp4`, order: index,
    status: index % 2 ? "paused" : "completed", received: 1024, total: 1024, speed: 0,
    createdAt: "2026-09-01T10:00:00Z", startedAt: "2026-09-02T10:00:00Z",
    completedAt: index % 2 ? undefined : "2026-09-02T10:01:30Z", updatedAt: "2026-09-02T10:01:30Z",
  }));
  await page.route("**/api/downloads", (route) => route.fulfill({ json: { jobs, halt: null } }));
  await page.goto("/");
  await page.getByRole("button", { name: "Stahování", exact: true }).click();
  const rows = page.locator(".dl-row:visible");
  await expect(rows).toHaveCount(20);
  const filters = page.getByRole("button", { name: /^Další filtry/ });
  await expect(filters).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByLabel("Hledat název nebo cestu")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  const firstDetails = rows.first().getByRole("button", { name: /^Podrobnosti:/ });
  if (await firstDetails.isVisible()) {
    await expect(rows.first().locator(".dl-details")).toHaveCount(0);
    const card = await rows.first().boundingBox();
    expect(card!.height).toBeLessThan(240);
    await firstDetails.click();
    await expect(rows.first().locator(".dl-details")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
    await firstDetails.click();
  }
  await page.screenshot({ path: `e2e/.tmp/queue-compact-${testInfo.project.name}.png` });
  await page.locator("#dl-paused").getByRole("button", { name: "Další", exact: true }).click();
  await expect(rows.first()).toContainText("Queue 41");
  await page.locator("#dl-completed .dl-sec-toggle").click();
  await filters.click();
  await page.getByRole("combobox", { name: "Řadit podle", exact: true }).selectOption("titleSort");
  await page.getByRole("combobox", { name: "Směr", exact: true }).selectOption("desc");
  await expect(page.locator("#dl-completed .dl-row").first()).toContainText("Queue 44");
  await page.getByRole("combobox", { name: "Stav", exact: true }).selectOption("completed");
  await page.getByRole("combobox", { name: "Položek na stránce", exact: true }).selectOption("50");
  await expect(rows).toHaveCount(23);
  await page.getByRole("combobox", { name: "Filtrovat datum", exact: true }).selectOption("completedAt");
  await page.getByLabel("Od", { exact: true }).fill("2026-09-03");
  await expect(rows).toHaveCount(0);
  await expect(page.getByText("Žádné odpovídající položky").first()).toBeVisible();
  await page.getByRole("button", { name: "Zrušit filtry" }).first().click();
  await page.getByLabel("Hledat název nebo cestu").fill("Queue 00");
  await expect(rows).toHaveCount(1);
  const detailsToggle = rows.first().getByRole("button", { name: /^Podrobnosti:/ });
  if (await detailsToggle.isVisible()) await detailsToggle.click();
  await expect(rows.first().locator(".dl-details")).toBeVisible();
  await expect(rows.first().locator(".dl-details")).toContainText("Začátek");
  await filters.click();
  await expect(filters).toHaveAttribute("aria-expanded", "false");
  await expect(rows).toHaveCount(1);
  await expect(page.getByLabel("Hledat název nebo cestu")).toHaveValue("Queue 00");
  await filters.click();
  await page.screenshot({ path: `e2e/.tmp/queue-${testInfo.project.name}.png`, fullPage: true });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
  for (const control of await page.locator(".dl-filters input, .dl-filters select, .dl-pager button").all()) {
    const box = await control.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    const parent = await control.locator("..").boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(parent!.x + parent!.width + 1);
  }
});

test("row menus stay inside the viewport", async ({ page }) => {
  const jobs = [
    ...Array.from({ length: 5 }, (_, index) => ({
      ...baseJob, id: `queued-${index}`, title: `Queued ${index}`, target: "", order: index, status: "queued",
    })),
    ...Array.from({ length: 22 }, (_, index) => ({
      ...baseJob, id: `paused-${index}`, title: `Paused ${index}`, target: "", order: 5 + index, status: "paused",
    })),
  ];
  await page.route("**/api/downloads", (route) => route.fulfill({ json: { jobs, halt: null } }));

  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await reopen(page);
    await page.getByRole("button", { name: "Stahování", exact: true }).click();
    for (const section of ["#dl-queued", "#dl-paused"]) {
      const lastRow = page.locator(`${section} .dl-row`).last();
      await lastRow.scrollIntoViewIfNeeded();
      await lastRow.locator(".dl-menu-btn").click();
      const menu = page.locator("body > .dl-menu");
      await expect(menu).toBeVisible();
      const box = await menu.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.y).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
      expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
      const lastItem = menu.getByRole("menuitem").last();
      const itemBox = await lastItem.boundingBox();
      expect(itemBox).not.toBeNull();
      const hit = await page.evaluate(({ x, y }) => {
        const item = [...document.querySelectorAll<HTMLElement>(".dl-menu [role=menuitem]")].at(-1);
        const element = document.elementFromPoint(x, y);
        return Boolean(item && element && (element === item || item.contains(element)));
      }, { x: itemBox!.x + itemBox!.width / 2, y: itemBox!.y + itemBox!.height / 2 });
      expect(hit).toBe(true);
      await page.keyboard.press("Escape");
    }
  }
});

test("a wrapped status pill never paints over the progress column", async ({ page }) => {
  const jobs = [{
    ...baseJob,
    id: "library-paused",
    title: "Library wait",
    target: "",
    order: 0,
    status: "paused",
    pauseReason: "library",
    received: 250_000_000,
  }];
  await page.route("**/api/downloads", (route) => route.fulfill({ json: { jobs, halt: null } }));

  for (const width of [1280, 1100]) {
    await page.setViewportSize({ width, height: 800 });
    await reopen(page);
    await page.getByRole("button", { name: "Stahování", exact: true }).click();
    const queueRow = page.locator('.dl-row[data-id="library-paused"]');
    const pill = await queueRow.locator(".dl-cell-status .dl-pill").boundingBox();
    const metric = await queueRow.locator(".dl-metric").boundingBox();
    expect(pill).not.toBeNull();
    expect(metric).not.toBeNull();
    expect(pill!.x + pill!.width).toBeLessThanOrEqual(metric!.x + 1);
  }
});

test("download titles keep enough width at narrow breakpoints", async ({ page }) => {
  const jobs = [{
    ...baseJob,
    id: "long-title",
    title: "A very long download title that cannot be allowed to collapse to an ellipsis-only stub",
    target: "",
    order: 0,
    status: "queued",
  }];
  await page.route("**/api/downloads", (route) => route.fulfill({ json: { jobs, halt: null } }));

  for (const width of [900, 760, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await reopen(page);
    await page.getByRole("button", { name: "Stahování", exact: true }).click();
    await expect(page.locator(".dl-name").first()).toBeVisible();
    const widths = await page.locator(".dl-name").evaluateAll((names) =>
      names.map((name) => name.getBoundingClientRect().width));
    expect(widths.every((value) => value >= 120)).toBe(true);
  }
});
